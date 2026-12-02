import React, { useState, useMemo, useEffect, useRef } from 'react';
import * as XLSX from 'xlsx';
import { Agent, Client, ClientManagementHistoryItem, Country, DynamicField, GestionAuditRecord, ManagementState, MoraRange, Priority, isClientAssignedToAgent } from '../types';
import { authenticatedApiFetch } from '../services/authService';
import { mergeAgentManagementHistory } from '../utils/agentManagementHistory';
import { buildSharedAgentAuditRecords } from '../utils/sharedManagement';
import { REMOVED_FROM_AGENT_LISTS_REASONS, getTipificationRemovalReason, type GeneralPortfolioManagementBlockReason } from '../utils/managementEligibility';
import {
  getAgendaEligibilityReadWarning,
  hasConfirmedAgendaSnapshot,
  getManagementReadWarning,
  getMonthlyStateReadWarning,
} from '../utils/authoritativeManagement';
import {
  buildFutureAgendaUnavailableCodes,
  buildDailyAgendaPriorityPlan,
  buildLatestExplicitRescheduleDates,
  buildLateMonthFollowUpCodes,
  buildNoPromiseFollowUpCodes,
  buildOverdueUnpaidPromiseCodes,
  buildPromiseUnavailableCodes,
  calculateDailyAgendaProgress,
  composeDailyAgenda,
  filterAgendaClientsByInvoiceEligibility,
  filterAgendaClientsByVerifiedOutstandingBalance,
  filterAgendaSlotsByEligibleCodes,
  includeVerifiedOverduePromiseCandidates,
  keepEligibleAgendaFollowUps,
  keepResolvedCodesWithoutOutstandingBalance,
  preserveCompletedDailySlots,
  selectDailyAgendaRefillCandidates,
} from '../utils/dailyAgenda';
import {
  buildDailyAgendaDisplaySlots,
  getDailyAgendaDisplayCounts,
} from '../utils/dailyAgendaView';
import type { DailyAgendaDisplaySlot } from '../utils/dailyAgendaView';
import { buildDailyAgendaReportRows, createDailyAgendaPrintHtml } from '../utils/dailyAgendaReport';
import { GestionReadOnlyModal } from './GestionReadOnlyModal';
import { ClientManagementHistory } from './ClientManagementHistory';
import {
  MORA_PHASES,
  buildWorkloadSchedule1To21,
  calculateMoraRange,
  getOperationalBusinessDayNumbers,
  isBusinessDayOfMonth,
  normalizeToBusinessDay,
  ScheduledCallSlot,
  OPERATIONAL_DAYS_MAX,
  PROMISE_FOLLOWUP_START_DAY,
  BUSINESS_HOURS_SLOTS,
} from '../utils/moraLogic';
import {
  formatMonthLabel,
  getElSalvadorDateKey,
  getElSalvadorDateParts,
  getManagementScheduledDateKey,
  getRecordDateKey,
  isCountableManagement,
  isComplianceEligibleManagement,
  getWeekStartDateKey,
  shiftDateKey,
  toDateKey,
} from '../utils/gestionDates';
import {
  Users,
  PhoneCall,
  Clock,
  Download,
  Search,
  Filter,
  ArrowUpDown,
  ChevronDown,
  CheckCircle2,
  Calendar,
  CalendarDays,
  AlertCircle,
  TrendingUp,
  FileSpreadsheet,
  Flame,
  CheckCheck,
  PhoneForwarded,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Wallet,
  Sparkles,
  Eye,
  History,
  Plus,
  Printer,
} from 'lucide-react';

interface AgentDashboardProps {
  currentCountry: Country;
  agent: Agent;
  clients: Client[];
  onOpenGestionModal: (client: Client) => void;
  onPortfolioRefreshRequest?: () => void;
  initialSelectedDayKey?: string;
  onSelectedDayChange?: (dateKey: string) => void;
  onEditSavedGestion?: (record: GestionAuditRecord, client: Client) => void;
  selectedRangeFilter: MoraRange | 'TODOS';
  onSelectRange: (range: MoraRange | 'TODOS') => void;
  activeModule?: string;
  clientsPerDay?: number;
  readOnly?: boolean;
  dynamicFields?: DynamicField[];
}

function getInitialSelectedDateParts(dateKey?: string) {
  const match = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const normalizedKey = new Date(Date.UTC(year, month - 1, day, 12)).toISOString().slice(0, 10);
    if (normalizedKey === dateKey) return { year, month, day };
  }
  return getElSalvadorDateParts();
}

function getPreviousMonthKey(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number);
  const previousYear = month === 1 ? year - 1 : year;
  const previousMonth = month === 1 ? 12 : month - 1;
  return `${previousYear}-${String(previousMonth).padStart(2, '0')}`;
}

type MonthlyManagementSummary = {
  id: string;
  clientCode: string;
  clientName?: string;
  country: Country;
  agreement: string;
  outcome: 'contact' | 'promise' | 'payment_received';
  status: string;
  scheduledForDate: string;
  createdAt: string;
  agentId: string;
  time: string;
  channel: string;
  contactSuccess: string;
  durationSeconds?: number;
  committedAmount?: number;
  deadlineDate?: string;
  promiseTime?: string;
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  observations: string;
  aiVerdict?: 'Válida' | 'Inválida';
  aiScore?: number;
  totalDebt?: number;
  callRoundLabel?: string;
  dynamicValues?: Record<string, unknown>;
};

export const AgentDashboard: React.FC<AgentDashboardProps> = ({
  currentCountry,
  agent,
  clients,
  onOpenGestionModal,
  onPortfolioRefreshRequest,
  initialSelectedDayKey,
  onSelectedDayChange,
  onEditSavedGestion,
  selectedRangeFilter,
  onSelectRange,
  activeModule,
  clientsPerDay = 40,
  readOnly = false,
  dynamicFields = [],
}) => {
  const portfolioRefreshRequestRef = useRef(onPortfolioRefreshRequest);
  portfolioRefreshRequestRef.current = onPortfolioRefreshRequest;
  const [activeTab, setActiveTab] = useState<'lista-gestion' | 'mi-cartera' | 'metricas'>('lista-gestion');
  const [now, setNow] = useState<Date>(() => new Date());
  const [initialSelectedDate] = useState(() => getInitialSelectedDateParts(initialSelectedDayKey));
  const [selectedDayOfMonth, setSelectedDayOfMonth] = useState<number>(() =>
    normalizeToBusinessDay(
      initialSelectedDate.year,
      initialSelectedDate.month - 1,
      initialSelectedDate.day,
      new Date(initialSelectedDate.year, initialSelectedDate.month, 0).getDate(),
    ),
  );
  const [selectedMonthKey, setSelectedMonthKey] = useState<string>(
    () => `${initialSelectedDate.year}-${String(initialSelectedDate.month).padStart(2, '0')}`,
  );
  const previousCurrentMonthKey = useRef(selectedMonthKey);
  const [selectedPeriod, setSelectedPeriod] = useState<'hoy' | 'semana' | 'mes'>('hoy');
  const [viewingGestion, setViewingGestion] = useState<GestionAuditRecord | null>(null);
  const [expandedHistoryClientCode, setExpandedHistoryClientCode] = useState<string>('');
  const [dailySearchTerm, setDailySearchTerm] = useState<string>('');
  const [dailyStateFilter, setDailyStateFilter] = useState<string>('TODOS');

  const [stateFilter, setStateFilter] = useState<string>('TODOS');
  const [priorityFilter, setPriorityFilter] = useState<string>('TODOS');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [monthlyAssignedClientCodes, setMonthlyAssignedClientCodes] = useState<string[]>([]);
  const [monthlyResolvedCodes, setMonthlyResolvedCodes] = useState<string[]>([]);
  const [previousMonthPaidCodes, setPreviousMonthPaidCodes] = useState<string[]>([]);
  const [monthlyAgendaEligibleCodes, setMonthlyAgendaEligibleCodes] = useState<string[]>([]);
  const [monthlyAgendaMoraByCode, setMonthlyAgendaMoraByCode] = useState<Record<string, number>>({});
  const [agendaEligibilityStats, setAgendaEligibilityStats] = useState<{
    assignedClientCount: number | null;
    priorInvoiceClientCount: number;
    eligibleClientCount: number;
  } | null>(null);
  const [agendaRefreshSummary, setAgendaRefreshSummary] = useState<{
    attempted: number;
    checked: number;
    unavailable: number;
    moraUpdated: number;
  } | null>(null);
  const [monthlyManagedSummaries, setMonthlyManagedSummaries] = useState<MonthlyManagementSummary[]>([]);
  const [generalPortfolioManagementBlocks, setGeneralPortfolioManagementBlocks] = useState<Array<{
    clientCode: string;
    reason: Exclude<GeneralPortfolioManagementBlockReason, null>;
  }>>([]);
  const [generalPortfolioManagementBlocksVerified, setGeneralPortfolioManagementBlocksVerified] = useState(false);
  const [monthlyStateLoadedForPeriod, setMonthlyStateLoadedForPeriod] = useState('');
  const confirmedMonthlySnapshotPeriodRef = useRef('');
  const [monthlyStateError, setMonthlyStateError] = useState('');
  const [monthlyAgendaHistoricalEligibleCodes, setMonthlyAgendaHistoricalEligibleCodes] = useState<string[]>([]);
  const [escalatedCodes, setEscalatedCodes] = useState<Set<string>>(() => new Set());
  const [escalatingCode, setEscalatingCode] = useState('');
  const [escalationMessage, setEscalationMessage] = useState('');
  useEffect(() => {
    if (readOnly) return;
    let active = true;
    void authenticatedApiFetch(`/api/cartera?action=escalados&pais=${encodeURIComponent(currentCountry)}`, { cache: 'no-store' })
      .then((response) => response.json())
      .then((payload) => {
        if (!active || !payload?.success || !Array.isArray(payload.escalations)) return;
        setEscalatedCodes(new Set(
          payload.escalations
            .filter((row: { status?: string }) => row.status !== 'Cerrado')
            .map((row: { clientCode?: string }) => String(row.clientCode || '').trim().toUpperCase()),
        ));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [currentCountry, readOnly]);
  const todayParts = getElSalvadorDateParts(now);
  const todayKey = getElSalvadorDateKey(now);
  const currentMonthKey = todayKey.slice(0, 7);
  const selectedPeriodKey = `${currentCountry}:${agent.id}:${selectedMonthKey}`;
  const monthlyStateLoaded = monthlyStateLoadedForPeriod === selectedPeriodKey;
  const [selectedYear, selectedMonth] = selectedMonthKey.split('-').map(Number);
  const selectedDayKey = toDateKey(selectedYear, selectedMonth, selectedDayOfMonth);
  const selectedWeekStartKey = getWeekStartDateKey(selectedDayKey);
  const operationalBusinessDays = getOperationalBusinessDayNumbers(selectedYear, selectedMonth - 1);
  const todayProtectedDay = selectedMonthKey === currentMonthKey
    ? operationalBusinessDays.filter((day) => day <= todayParts.day).at(-1) || 0
    : 0;
  const todaySelectionDay = normalizeToBusinessDay(
    todayParts.year,
    todayParts.month - 1,
    todayParts.day,
    new Date(todayParts.year, todayParts.month, 0).getDate(),
  );
  useEffect(() => {
    onSelectedDayChange?.(selectedDayKey);
  }, [onSelectedDayChange, selectedDayKey]);
  const weekDateKeys = Array.from({ length: 7 }, (_, index) => shiftDateKey(selectedWeekStartKey, index));
  const currentMonthLabel = formatMonthLabel(selectedYear, selectedMonth);
  const currentMonthShort = new Intl.DateTimeFormat('es-SV', {
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(selectedYear, selectedMonth - 1, 15, 12))).replace(/\./g, '');
  const selectedWeekdayLabel = new Intl.DateTimeFormat('es-SV', {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(selectedYear, selectedMonth - 1, selectedDayOfMonth, 12)));
  const monthOptions = Array.from({ length: 13 }, (_, index) => {
    const date = new Date(Date.UTC(todayParts.year, todayParts.month - 1 + index - 6, 1, 12));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    return {
      key: `${year}-${String(month).padStart(2, '0')}`,
      label: formatMonthLabel(year, month),
    };
  });

  useEffect(() => {
    const clock = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(clock);
  }, []);


  useEffect(() => {
    let isCurrentPeriod = true;
    let requestInFlight = false;
    let refreshQueued = false;
    let refreshAgendaOnFirstLoad = true;
    let portfolioRefreshRequested = false;
    let sanScanInProgress = false;
    confirmedMonthlySnapshotPeriodRef.current = '';
    setMonthlyStateLoadedForPeriod('');
    setMonthlyAssignedClientCodes([]);
    setMonthlyResolvedCodes([]);
    setMonthlyAgendaEligibleCodes([]);
    setMonthlyAgendaHistoricalEligibleCodes([]);
    setMonthlyAgendaMoraByCode({});
    setAgendaEligibilityStats(null);
    setAgendaRefreshSummary(null);
    setMonthlyManagedSummaries([]);
    setGeneralPortfolioManagementBlocks([]);
    setGeneralPortfolioManagementBlocksVerified(false);
    setMonthlyStateError('');
    const params = new URLSearchParams({
      action: 'estado-mensual',
      pais: currentCountry,
      mes: selectedMonthKey,
    });
    if (readOnly) params.set('agente_id', agent.id);
    const loadMonthlyState = async () => {
      if (requestInFlight) {
        refreshQueued = true;
        return;
      }
      requestInFlight = true;
      try {
        const requestParams = new URLSearchParams(params);
        requestParams.set('refreshAgenda', refreshAgendaOnFirstLoad ? '1' : '0');
        refreshAgendaOnFirstLoad = false;
        const response = await authenticatedApiFetch(`/api/cartera?${requestParams.toString()}`, {
          cache: 'no-store',
        });
        const payload = await response.json().catch(() => ({}));
        if (
          !response.ok
          || !payload.success
          || !Array.isArray(payload.states)
          || !Array.isArray(payload.managed)
          || !Array.isArray(payload.assignedClientCodes)
        ) {
          const details = [payload.error, payload.message].filter(Boolean).join(': ');
          throw new Error(details || 'El servidor no devolvió la bitácora persistida completa.');
        }
        if (!isCurrentPeriod) return;
        const managementWarning = getManagementReadWarning(payload);
        const agendaWarning = getAgendaEligibilityReadWarning(payload);
        const monthlyWarning = getMonthlyStateReadWarning(payload);
        const hasLastGoodSnapshot = hasConfirmedAgendaSnapshot(
          confirmedMonthlySnapshotPeriodRef.current,
          selectedPeriodKey,
        );
        if (hasLastGoodSnapshot && (managementWarning || agendaWarning || monthlyWarning)) {
          return;
        }
        if (managementWarning) {
          setMonthlyAssignedClientCodes([]);
          setMonthlyResolvedCodes([]);
          setMonthlyAgendaEligibleCodes([]);
          setMonthlyAgendaHistoricalEligibleCodes([]);
          setMonthlyAgendaMoraByCode({});
          setAgendaEligibilityStats(null);
          setAgendaRefreshSummary(null);
          setMonthlyManagedSummaries([]);
          setGeneralPortfolioManagementBlocks([]);
          setGeneralPortfolioManagementBlocksVerified(false);
          setMonthlyStateError(`No se pudo verificar la bitácora en Supabase (${managementWarning}). La agenda queda bloqueada para no mostrar gestiones como pendientes.`);
          setMonthlyStateLoadedForPeriod('');
          return;
        }
        setMonthlyAssignedClientCodes(
          payload.assignedClientCodes.map((code: unknown) =>
            String(code || '').trim().toUpperCase(),
          ).filter(Boolean),
        );
        const rawAgendaStats = payload.agendaEligibilityStats;
        setAgendaEligibilityStats(
          rawAgendaStats && typeof rawAgendaStats === 'object'
            ? {
                assignedClientCount: rawAgendaStats.assignedClientCount !== null
                  && Number.isFinite(Number(rawAgendaStats.assignedClientCount))
                  ? Number(rawAgendaStats.assignedClientCount)
                  : null,
                priorInvoiceClientCount: Number(rawAgendaStats.priorInvoiceClientCount) || 0,
                eligibleClientCount: Number(rawAgendaStats.eligibleClientCount) || 0,
              }
            : null,
        );
        const rawRefreshSummary = payload.agendaRefreshSummary;
        setAgendaRefreshSummary(
          rawRefreshSummary && typeof rawRefreshSummary === 'object'
            ? {
                attempted: Number(rawRefreshSummary.attempted) || 0,
                checked: Number(rawRefreshSummary.checked) || 0,
                unavailable: Number(rawRefreshSummary.unavailable) || 0,
                moraUpdated: Number(rawRefreshSummary.moraUpdated) || 0,
              }
            : null,
        );
        const scanStillRunning = Array.isArray(payload.syncWarnings)
          && payload.syncWarnings.includes('AGENDA_SYNC:IN_PROGRESS');
        if (
          !readOnly
          && (
            (!portfolioRefreshRequested && Number(rawRefreshSummary?.checked) > 0)
            || (sanScanInProgress && !scanStillRunning)
          )
        ) {
          portfolioRefreshRequested = true;
          portfolioRefreshRequestRef.current?.();
        }
        sanScanInProgress = scanStillRunning;
        setMonthlyAgendaEligibleCodes(
          !agendaWarning && Array.isArray(payload.agendaEligibleCodes)
            ? payload.agendaEligibleCodes.map((code: unknown) => String(code || '').trim().toUpperCase()).filter(Boolean)
            : [],
        );
        setMonthlyAgendaHistoricalEligibleCodes(
          Array.isArray(payload.agendaHistoricalEligibleCodes)
            ? payload.agendaHistoricalEligibleCodes.map((code: unknown) => String(code || '').trim().toUpperCase()).filter(Boolean)
            : [],
        );
        const verifiedMoraPayload = payload.agendaEligibleMoraByCode;
        const verifiedMoraByCode: Record<string, number> = {};
        if (
          verifiedMoraPayload
          && typeof verifiedMoraPayload === 'object'
          && !Array.isArray(verifiedMoraPayload)
        ) {
          Object.entries(verifiedMoraPayload as Record<string, unknown>).forEach(([code, value]) => {
            const normalizedCode = code.trim().toUpperCase();
            const daysArrears = Number(value);
            if (normalizedCode && Number.isFinite(daysArrears) && daysArrears > 0) {
              verifiedMoraByCode[normalizedCode] = daysArrears;
            }
          });
        }
        setMonthlyAgendaMoraByCode(agendaWarning ? {} : verifiedMoraByCode);
        const states = Array.isArray(payload.states) ? payload.states : [];
        setMonthlyResolvedCodes(
          states
            .filter((state: any) => state.pais === currentCountry && state.mes_periodo === selectedMonthKey)
            .map((state: any) => String(state.codigo_cliente)),
        );
        const paidCodes = Array.isArray(payload.previousMonthPaidCodes)
          ? payload.previousMonthPaidCodes
              .map((code: unknown) => String(code || '').trim().toUpperCase())
              .filter(Boolean)
          : [];
        setPreviousMonthPaidCodes(selectedMonthKey >= currentMonthKey ? paidCodes : []);
        setMonthlyManagedSummaries(
          payload.managed.filter((record: any) => {
            const rescheduleDate = String(record.dynamicValues?.rescheduleDate || record.dynamicValues?.scheduledDate || '').slice(0, 10);
            const isRescheduledIntoSelectedMonth = record.status === 'Reprogramado'
              && rescheduleDate.slice(0, 7) === selectedMonthKey;
            const isPaidInPreviousMonth = record.outcome === 'payment_received'
              && String(record.dynamicValues?.periodMonth || '').slice(0, 7) === getPreviousMonthKey(selectedMonthKey);
            return record.country === currentCountry
              && (
                String(record.scheduledForDate || '').slice(0, 7) === selectedMonthKey
                || isRescheduledIntoSelectedMonth
                || isPaidInPreviousMonth
              )
              && record.id
              && record.clientCode;
          }) as MonthlyManagementSummary[]
        );
        const blocks = payload.generalPortfolioManagementBlocks;
        const blocksVerified = payload.generalPortfolioManagementBlocksVerified === true
          && Array.isArray(blocks)
          && blocks.every((block: any) =>
            typeof block?.clientCode === 'string'
            && (block.reason === 'promise_pending' || block.reason === 'rescheduled_future')
          );
        setGeneralPortfolioManagementBlocks(
          blocksVerified
            ? blocks.map((block: any) => ({
                clientCode: block.clientCode,
                reason: block.reason,
              }))
            : [],
        );
        setGeneralPortfolioManagementBlocksVerified(blocksVerified);
        const stateErrors = [
          monthlyWarning
            ? `Las gestiones sí se verificaron; no se pudo actualizar el estado mensual de pagos (${monthlyWarning}).`
            : '',
          agendaWarning
            ? `No se pudo verificar la mora de facturas anteriores (${agendaWarning}); la prioridad por mora se omite y solo se usarán saldos positivos verificados.`
            : '',
        ].filter(Boolean);
        setMonthlyStateError(stateErrors.join(' '));
        setMonthlyStateLoadedForPeriod(selectedPeriodKey);
        if (!agendaWarning && !monthlyWarning) {
          confirmedMonthlySnapshotPeriodRef.current = selectedPeriodKey;
        }
      } catch (error) {
        if (isCurrentPeriod) {
          if (hasConfirmedAgendaSnapshot(confirmedMonthlySnapshotPeriodRef.current, selectedPeriodKey)) {
            return;
          }
          const details = error instanceof Error ? error.message : 'Error desconocido';
          setMonthlyStateError(`No se pudo sincronizar las gestiones del día (${details}).`);
          setMonthlyStateLoadedForPeriod('');
          setMonthlyAssignedClientCodes([]);
          setMonthlyResolvedCodes([]);
          setPreviousMonthPaidCodes([]);
          setMonthlyAgendaEligibleCodes([]);
          setMonthlyAgendaHistoricalEligibleCodes([]);
          setMonthlyAgendaMoraByCode({});
          setAgendaEligibilityStats(null);
          setAgendaRefreshSummary(null);
          setMonthlyManagedSummaries([]);
          setGeneralPortfolioManagementBlocks([]);
          setGeneralPortfolioManagementBlocksVerified(false);
        }
      } finally {
        requestInFlight = false;
        if (refreshQueued && isCurrentPeriod) {
          refreshQueued = false;
          void loadMonthlyState();
        }
      }
    };
    void loadMonthlyState();
    const refreshInterval = window.setInterval(() => void loadMonthlyState(), 30_000);
    window.addEventListener('focus', loadMonthlyState);
    window.addEventListener('red-cobranza:audit-sync-complete', loadMonthlyState);
    return () => {
      isCurrentPeriod = false;
      window.clearInterval(refreshInterval);
      window.removeEventListener('focus', loadMonthlyState);
      window.removeEventListener('red-cobranza:audit-sync-complete', loadMonthlyState);
    };
  }, [agent.id, currentCountry, readOnly, selectedMonthKey, selectedPeriodKey]);

  useEffect(() => {
    if (selectedMonthKey === currentMonthKey) {
      setSelectedDayOfMonth(todaySelectionDay);
    }
  }, [todayParts.day, todayParts.month, todayParts.year, selectedMonthKey, currentMonthKey, todaySelectionDay]);

  useEffect(() => {
    const previousCurrentMonth = previousCurrentMonthKey.current;
    if (previousCurrentMonth === currentMonthKey) return;
    previousCurrentMonthKey.current = currentMonthKey;
    if (selectedMonthKey === previousCurrentMonth) {
      setSelectedMonthKey(currentMonthKey);
      setSelectedDayOfMonth(todayParts.day);
      setSelectedPeriod('hoy');
    }
  }, [currentMonthKey, selectedMonthKey, todayParts.day]);

  useEffect(() => {
    if (activeModule === 'mi-cartera') {
      setActiveTab('mi-cartera');
    } else if (activeModule === 'lista-gestion') {
      setActiveTab('lista-gestion');
    }
  }, [activeModule]);

  const effectiveMonthlyResolvedCodes = useMemo(
    () => keepResolvedCodesWithoutOutstandingBalance(
      monthlyResolvedCodes,
      clients.filter((client) => client.country === currentCountry),
    ),
    [monthlyResolvedCodes, clients, currentCountry],
  );

  // Filter clients assigned to this agent and matching active filters (only active clients)
  const assignedCodeSet = new Set(monthlyAssignedClientCodes);
  const agentClients = clients
    .filter((c) => {
      if (c.country !== currentCountry) return false;
      // Exclude inactive clients strictly as requested: "solo los activos deben salir en este sistema"
      const s = String(c.estatus || c.status || '').toUpperCase();
      if (s.includes('INACT') || s.includes('BAJA') || s.includes('CANCEL') || s.includes('SUSPEND') || s === 'NO ACTIVO') {
        return false;
      }
      // If client has assignedAgentId, it must belong to this agent
      return monthlyStateLoaded
        ? assignedCodeSet.has(c.code.trim().toUpperCase())
        : isClientAssignedToAgent(c, agent.id);
    })
    .map((client) => {
      const verifiedDaysArrears = selectedMonthKey >= currentMonthKey
        ? monthlyAgendaMoraByCode[client.code.trim().toUpperCase()]
        : undefined;
      const currentClient = Number.isFinite(verifiedDaysArrears)
        ? {
            ...client,
            daysArrears: Number(verifiedDaysArrears),
            moraRange: calculateMoraRange(Number(verifiedDaysArrears)),
          }
        : client;
      if (!monthlyStateLoaded) return currentClient;
      const isResolvedForMonth = effectiveMonthlyResolvedCodes.includes(client.code);
      if (isResolvedForMonth) return { ...currentClient, state: 'Resuelto' as ManagementState };
      return currentClient.state === 'Resuelto'
        ? { ...currentClient, state: 'Pendiente' as ManagementState }
        : currentClient;
    })
    .sort((a, b) =>
      b.daysArrears - a.daysArrears
      || a.code.trim().toUpperCase().localeCompare(b.code.trim().toUpperCase())
    );

  const authoritativeAgentClients = monthlyStateLoaded
    ? agentClients
    : [];
  const totalAssigned = authoritativeAgentClients.length;
  const resolvedPortfolioClients = authoritativeAgentClients
    .filter((client) => client.state === 'Resuelto').length;
  const portfolioEffectiveness = totalAssigned > 0
    ? Number(((resolvedPortfolioClients / totalAssigned) * 100).toFixed(1))
    : 0;
  const sharedAgentAuditRecords = buildSharedAgentAuditRecords(authoritativeAgentClients, agent);
  const serverManagedAuditRecords: GestionAuditRecord[] = monthlyManagedSummaries.flatMap((summary) => {
    const client = authoritativeAgentClients.find((candidate) => candidate.code === summary.clientCode);
    if (sharedAgentAuditRecords.some((record) => record.id === `shared-${summary.id}-${agent.id}`)) return [];
    const createdAt = new Date(summary.createdAt);
    if (Number.isNaN(createdAt.getTime())) return [];
    return [{
      id: summary.id,
      timestamp: summary.createdAt,
      date: new Intl.DateTimeFormat('es-SV', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'America/El_Salvador',
      }).format(createdAt),
      scheduledForDate: summary.scheduledForDate,
      time: summary.time || new Intl.DateTimeFormat('es-SV', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone: 'America/El_Salvador',
      }).format(createdAt),
      agentId: agent.id,
      agentName: agent.name,
      clientCode: summary.clientCode,
      clientName: client?.name || summary.clientName || summary.clientCode,
      country: summary.country,
      channel: summary.channel || 'Gestión',
      durationSeconds: summary.durationSeconds,
      contactSuccess: summary.contactSuccess || '',
      agreement: summary.agreement,
      committedAmount: summary.committedAmount,
      deadlineDate: summary.deadlineDate,
      promiseTime: summary.promiseTime,
      contactName: summary.contactName,
      contactPhone: summary.contactPhone,
      contactEmail: summary.contactEmail,
      observations: summary.observations || '',
      aiVerdict: summary.aiVerdict || 'Válida',
      aiScore: summary.aiScore,
      totalDebt: summary.totalDebt ?? client?.totalDebt,
      callRoundLabel: summary.callRoundLabel,
      dynamicValues: {
        ...(summary.dynamicValues || {}),
        scheduledForDate: summary.scheduledForDate,
        periodMonth: String(summary.dynamicValues?.periodMonth || selectedMonthKey),
        paymentOutcome: summary.outcome === 'payment_received' ? 'payment_received' : summary.dynamicValues?.paymentOutcome,
      },
      status: summary.status as ManagementState,
    }];
  });
  const agentAuditRecords = [...sharedAgentAuditRecords, ...serverManagedAuditRecords];
  const generalManagementBlockReasonByCode = useMemo(() => {
    return new Map(generalPortfolioManagementBlocks.map((block) => [
      block.clientCode.trim().toUpperCase(),
      block.reason,
    ]));
  }, [generalPortfolioManagementBlocks]);
  const allMonthsPromiseRecords = agentAuditRecords.map((record) => ({
    clientCode: record.clientCode,
    agreement: record.agreement,
    paymentOutcome: String(record.dynamicValues?.paymentOutcome || ''),
    periodMonth: String(record.dynamicValues?.periodMonth || '').slice(0, 7),
    assignedDate: String(record.dynamicValues?.scheduledForDate || record.scheduledForDate || '').slice(0, 10)
      || getRecordDateKey(record)
      || '',
    deadlineDate: String(record.deadlineDate || record.dynamicValues?.deadlineDate || ''),
    promiseVerificationStatus: String(record.dynamicValues?.promiseVerificationStatus || ''),
    promiseVerifiedAt: String(record.dynamicValues?.promiseVerifiedAt || ''),
    rescheduleDate: String(record.dynamicValues?.rescheduleDate || record.dynamicValues?.scheduledDate || ''),
    callRoundLabel: record.callRoundLabel,
    status: record.status,
    timestamp: record.timestamp,
    countable: isCountableManagement(record),
  }));
  const agendaManagementRecords = agentAuditRecords.flatMap((record) => {
    const periodMonth = String(record.dynamicValues?.periodMonth || '').slice(0, 7);
    const dynamicScheduledDate = String(record.dynamicValues?.scheduledForDate || '').slice(0, 10);
    const recordScheduledDate = String(record.scheduledForDate || '').slice(0, 10);
    const createdDate = getRecordDateKey(record) || '';
    const recordMonth = dynamicScheduledDate.slice(0, 7)
      || periodMonth
      || recordScheduledDate.slice(0, 7)
      || getRecordDateKey(record)?.slice(0, 7)
      || '';
    const rescheduleDate = String(record.dynamicValues?.rescheduleDate || record.dynamicValues?.scheduledDate || '').slice(0, 10);
    const isRescheduledIntoSelectedMonth = record.status === 'Reprogramado'
      && rescheduleDate.slice(0, 7) === selectedMonthKey;
    const isPaidInPreviousMonth = String(record.dynamicValues?.paymentOutcome || '') === 'payment_received'
      && periodMonth === getPreviousMonthKey(selectedMonthKey);
    if (recordMonth !== selectedMonthKey && !isRescheduledIntoSelectedMonth && !isPaidInPreviousMonth) return [];
    const assignedDate = dynamicScheduledDate || recordScheduledDate || createdDate;
    return [{
    clientCode: record.clientCode,
    agreement: record.agreement,
    paymentOutcome: String(record.dynamicValues?.paymentOutcome || ''),
    assignedDate,
    deadlineDate: String(record.deadlineDate || record.dynamicValues?.deadlineDate || ''),
    promiseVerificationStatus: String(record.dynamicValues?.promiseVerificationStatus || ''),
    promiseVerifiedAt: String(record.dynamicValues?.promiseVerifiedAt || ''),
    rescheduleDate,
    periodMonth,
    callRoundLabel: record.callRoundLabel,
    status: record.status,
    timestamp: record.timestamp,
    countable: isCountableManagement(record),
    }];
  });
  const latestManagementByClient = new Map<string, GestionAuditRecord>();
  const managementByClientDate = new Map<string, GestionAuditRecord>();
  agentAuditRecords.forEach((record) => {
    const scheduledDate = getManagementScheduledDateKey(record);
    if (!scheduledDate) return;
    const key = `${record.country}:${record.clientCode.trim().toUpperCase()}:${scheduledDate}`;
    const existing = managementByClientDate.get(key);
    const recordTimestamp = Date.parse(record.timestamp || '') || 0;
    const existingTimestamp = Date.parse(existing?.timestamp || '') || 0;
    if (!existing || recordTimestamp >= existingTimestamp) managementByClientDate.set(key, record);
  });
  serverManagedAuditRecords.forEach((record) => {
    if (!isCountableManagement(record)) return;
    const scheduledDate = getManagementScheduledDateKey(record);
    if (!scheduledDate || scheduledDate.slice(0, 7) !== selectedMonthKey) return;
    const key = `${record.country}:${record.clientCode.trim().toUpperCase()}`;
    const existing = latestManagementByClient.get(key);
    const recordTimestamp = Date.parse(record.timestamp || '') || 0;
    const existingTimestamp = Date.parse(existing?.timestamp || '') || 0;
    if (!existing || recordTimestamp >= existingTimestamp) latestManagementByClient.set(key, record);
  });
  const removedFromListsCodes = useMemo(() => {
    const codes = new Set<string>(escalatedCodes);
    generalPortfolioManagementBlocks.forEach((block) => {
      if (REMOVED_FROM_AGENT_LISTS_REASONS.has(block.reason)) codes.add(block.clientCode.trim().toUpperCase());
    });
    const recordsByCode = new Map<string, GestionAuditRecord[]>();
    agentAuditRecords.forEach((record) => {
      const code = record.clientCode.trim().toUpperCase();
      recordsByCode.set(code, [...(recordsByCode.get(code) || []), record]);
    });
    recordsByCode.forEach((records, code) => {
      if (getTipificationRemovalReason(records, todayKey)) codes.add(code);
    });
    return codes;
  }, [escalatedCodes, generalPortfolioManagementBlocks, agentAuditRecords, todayKey]);
  const resolvedClientCodesThisMonth = useMemo(() => new Set([
    ...buildFutureAgendaUnavailableCodes(
      [...effectiveMonthlyResolvedCodes, ...previousMonthPaidCodes],
      agendaManagementRecords,
      selectedMonthKey,
    ),
    ...removedFromListsCodes,
  ]), [agendaManagementRecords, selectedMonthKey, effectiveMonthlyResolvedCodes, previousMonthPaidCodes, removedFromListsCodes]);
  const completedDailySlotKeys = useMemo(() => {
    const keys = new Set<string>();
    agentAuditRecords.forEach((record) => {
      if (!isCountableManagement(record)) return;
      const assignedDate = getManagementScheduledDateKey(record);
      if (!assignedDate || assignedDate.slice(0, 7) !== selectedMonthKey) return;
      keys.add(`${assignedDate}:${record.clientCode.trim().toUpperCase()}`);
    });
    return keys;
  }, [agentAuditRecords, selectedMonthKey]);
  const successfulContactCodesThisMonth = useMemo(() => {
    const codes = new Set<string>();
    if (selectedMonthKey !== currentMonthKey) return codes;
    agentAuditRecords.forEach((record) => {
      const contactResult = String(record.contactSuccess || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
      if (
        record.country === currentCountry
        && getRecordDateKey(record)?.slice(0, 7) === selectedMonthKey
        && contactResult === 'si'
      ) {
        codes.add(record.clientCode.trim().toUpperCase());
      }
    });
    return codes;
  }, [agentAuditRecords, currentCountry, selectedMonthKey, currentMonthKey]);
  const operationalDaysInWeek = weekDateKeys
    .filter((dateKey) => dateKey.slice(0, 7) === selectedMonthKey)
    .filter((dateKey) => {
      const day = Number(dateKey.slice(8, 10));
      return isBusinessDayOfMonth(selectedYear, selectedMonth - 1, day);
    })
    .filter((dateKey) => selectedMonthKey !== currentMonthKey || dateKey <= todayKey)
    .length;
  const dailyQuota = clientsPerDay;
  const effectiveDailyGoal = dailyQuota;
  const targetDaysInSelectedMonth = operationalBusinessDays.filter((day) =>
    selectedMonthKey !== currentMonthKey || day <= todayProtectedDay
  ).length;
  const periodGoal = selectedPeriod === 'hoy'
    ? (isBusinessDayOfMonth(selectedYear, selectedMonth - 1, selectedDayOfMonth) ? effectiveDailyGoal : 0)
    : selectedPeriod === 'semana'
      ? effectiveDailyGoal * operationalDaysInWeek
      : effectiveDailyGoal * targetDaysInSelectedMonth;
  const weekDays = weekDateKeys.map((dateKey) => {
    const weekday = new Intl.DateTimeFormat('es-SV', {
      weekday: 'short',
      timeZone: 'UTC',
    }).format(new Date(`${dateKey}T12:00:00Z`));
    return weekday.replace(/\./g, '').slice(0, 3);
  });
  // Priority sorting algorithm for monthly workload:
  // 1. Level of mora urgency: '120+' (5), '91-120' (4), '61-90' (3), '31-60' (2), '0-30' (1)
  // 2. Highest debt first within same tier
  // 3. Pending clients first before resolved ones
  const moraUrgencyWeight: Record<string, number> = {
    '120+': 5,
    '91-120': 4,
    '61-90': 3,
    '31-60': 2,
    '0-30': 1,
  };

  const prioritizedClients = useMemo(() => {
    const monthlyResolvedSet = new Set(
      effectiveMonthlyResolvedCodes.map((code) => String(code || '').trim().toUpperCase()),
    );
    return [...authoritativeAgentClients].sort((a, b) => {
      // A monthly payment resolution must not change the client's original
      // priority order on the day it was assigned; future-day exclusion happens
      // later when building the completed-aware schedule.
      const aResolved = a.state === 'Resuelto'
        && !monthlyResolvedSet.has(a.code.trim().toUpperCase()) ? 1 : 0;
      const bResolved = b.state === 'Resuelto'
        && !monthlyResolvedSet.has(b.code.trim().toUpperCase()) ? 1 : 0;
      if (aResolved !== bResolved) return aResolved - bResolved;

      // Higher mora range weight first
      const wA = moraUrgencyWeight[a.moraRange] || 0;
      const wB = moraUrgencyWeight[b.moraRange] || 0;
      if (wA !== wB) return wB - wA;

      // More days arrears first
      if (b.daysArrears !== a.daysArrears) return b.daysArrears - a.daysArrears;

      // Higher debt first
      return (b.totalDebt || 0) - (a.totalDebt || 0)
        || a.code.trim().toUpperCase().localeCompare(b.code.trim().toUpperCase());
    });
  }, [authoritativeAgentClients, effectiveMonthlyResolvedCodes]);

  // The same fixed portfolio is planned against whichever month the user selects.
  const daysInMonth = new Date(selectedYear, selectedMonth, 0).getDate();

  const workloadSchedule = useMemo(() => {
    // Current/future dates require a fresh SAN-verified positive balance.
    const scheduleClients = prioritizedClients.filter((client) => Number(client.daysArrears) > 0);
    const isCurrentOrFutureMonth = selectedMonthKey >= currentMonthKey;
    const outstandingBalanceClients = isCurrentOrFutureMonth
      ? filterAgendaClientsByVerifiedOutstandingBalance(scheduleClients)
      : scheduleClients;
    const outstandingBalanceCodes = new Set(
      outstandingBalanceClients.map((client) => client.code.trim().toUpperCase()),
    );
    const agendaClients = filterAgendaClientsByInvoiceEligibility(
      prioritizedClients,
      monthlyAgendaEligibleCodes,
      monthlyAgendaMoraByCode,
      { selectedMonthKey, currentMonthKey },
    ).filter((client) =>
      !isCurrentOrFutureMonth
      || outstandingBalanceCodes.has(client.code.trim().toUpperCase())
    );
    const dailyEligibleClients = (isCurrentOrFutureMonth ? outstandingBalanceClients : agendaClients)
      .filter((client) => Number(client.daysArrears) > 0);
    const noSuccessfulContactCodes = new Set(
      selectedMonthKey === currentMonthKey
        ? dailyEligibleClients
          .map((client) => client.code.trim().toUpperCase())
          .filter((code) => !successfulContactCodesThisMonth.has(code))
        : [],
    );
    const invoiceEligibleSet = new Set(
      dailyEligibleClients.map((client) => client.code.trim().toUpperCase()),
    );
    const schedule = buildWorkloadSchedule1To21(
      scheduleClients,
      selectedYear,
      selectedMonth - 1,
      clientsPerDay,
    );
    const protectedThroughDay = selectedMonthKey === currentMonthKey ? todayProtectedDay : 0;
    const legacyTodaySchedule = protectedThroughDay > 0
      ? buildWorkloadSchedule1To21(
        prioritizedClients
          .map((client) => ({
            ...client,
            totalDebt: 0,
            daysArrears: 0,
            moraRange: '0-30' as const,
          }))
          .sort((left, right) =>
            left.code.trim().toUpperCase().localeCompare(right.code.trim().toUpperCase())
          ),
        selectedYear,
        selectedMonth - 1,
        clientsPerDay,
        )[protectedThroughDay] || []
      : [];
    const explicitlyScheduled = prioritizedClients.filter(
      (client) => client.scheduledDate?.startsWith(selectedMonthKey)
    );

    [...explicitlyScheduled].reverse().forEach((client) => {
      for (const day of Object.keys(schedule)) {
        schedule[Number(day)] = schedule[Number(day)].filter((slot) => slot.client.code !== client.code);
      }
      const requestedDay = Number(client.scheduledDate?.slice(8, 10));
      const day = normalizeToBusinessDay(selectedYear, selectedMonth - 1, requestedDay, daysInMonth);
      if (!day || day > daysInMonth) return;
      const targetSlots = (schedule[day] ||= []);
      const round = client.callRound || 2;
      const label = client.callRoundLabel || `${round}ª Llamada (Seguimiento)`;
      targetSlots.unshift({
        client: { ...client, scheduledDay: day, callRound: round, callRoundLabel: label },
        scheduledDay: day,
        callRound: round,
        callRoundLabel: label,
        turnNumber: 1,
        timeSlot: client.scheduledTime || '08:00 AM',
      });
    });

    if (protectedThroughDay > 0 && protectedThroughDay <= daysInMonth) {
      const dateKey = toDateKey(selectedYear, selectedMonth, protectedThroughDay);
      const scheduledToday = explicitlyScheduled.filter(
        (client) => {
          const requestedDay = Number(String(client.scheduledDate || '').slice(8, 10));
          const scheduledDay = normalizeToBusinessDay(
            selectedYear,
            selectedMonth - 1,
            requestedDay,
            daysInMonth,
          );
          return toDateKey(selectedYear, selectedMonth, scheduledDay) === dateKey;
        },
      );
      const explicitlyScheduledTodayCodes = new Set(
        scheduledToday.map((client) => client.code.trim().toUpperCase()),
      );
      const clientByCode = new Map(
        prioritizedClients.map((client) => [client.code.trim().toUpperCase(), client]),
      );
      const preservedSlots = legacyTodaySchedule.flatMap((slot) => {
        const code = slot.client.code.trim().toUpperCase();
        const client = clientByCode.get(code);
        if (!client || explicitlyScheduledTodayCodes.has(code)) return [];
        return [{
          ...slot,
          client: {
            ...client,
            scheduledDay: protectedThroughDay,
            callRound: slot.callRound,
            callRoundLabel: slot.callRoundLabel,
          },
          scheduledDay: protectedThroughDay,
        }];
      });
      [...scheduledToday].reverse().forEach((client) => {
        const round = client.callRound || 2;
        const label = client.callRoundLabel || `${round}ª Llamada (Seguimiento)`;
        preservedSlots.unshift({
          client: { ...client, scheduledDay: protectedThroughDay, callRound: round, callRoundLabel: label },
          scheduledDay: protectedThroughDay,
          callRound: round,
          callRoundLabel: label,
          turnNumber: 1,
          timeSlot: client.scheduledTime || '08:00 AM',
        });
      });
      schedule[protectedThroughDay] = preservedSlots.map((slot, index) => ({
        ...slot,
        turnNumber: index + 1,
      }));
    }

    Object.keys(schedule).forEach((dayKey) => {
      const day = Number(dayKey);
      const scheduledDateKey = toDateKey(selectedYear, selectedMonth, day);
      const eligibleCodes = scheduledDateKey < todayKey
        ? monthlyAgendaHistoricalEligibleCodes
        : isCurrentOrFutureMonth
          ? outstandingBalanceCodes
          : monthlyAgendaEligibleCodes;
      schedule[day] = filterAgendaSlotsByEligibleCodes(
        schedule[day] || [],
        eligibleCodes,
        {
          selectedMonthKey,
          currentMonthKey,
        },
      );
    });

    // Keep explicit reschedules ahead of routine calls, moving lower-priority
    // calls into later open slots before filling remaining daily vacancies.
    const dailyTarget = clientsPerDay;
    const priorityIndex = new Map(scheduleClients.map((client, index) => [client.code, index]));
    for (const day of operationalBusinessDays) {
      if (day <= protectedThroughDay) continue;
      const daySlots = schedule[day] ||= [];
      while (daySlots.length > dailyTarget) {
        const displaced = daySlots.pop();
        if (!displaced) break;

        let destinationIndex = operationalBusinessDays.findIndex((businessDay) => businessDay > day);
        while (destinationIndex >= 0 && destinationIndex < operationalBusinessDays.length) {
          const destinationDay = operationalBusinessDays[destinationIndex];
          const destinationSlots = schedule[destinationDay] ||= [];
          if (
            destinationSlots.length < dailyTarget
            && !destinationSlots.some((slot) => slot.client.code === displaced.client.code)
          ) break;
          destinationIndex += 1;
        }
        if (destinationIndex < 0 || destinationIndex >= operationalBusinessDays.length) continue;

        const destinationDay = operationalBusinessDays[destinationIndex];
        const destinationSlots = schedule[destinationDay];
        displaced.scheduledDay = destinationDay;
        displaced.turnNumber = destinationSlots.length + 1;
        displaced.timeSlot = BUSINESS_HOURS_SLOTS[destinationSlots.length % BUSINESS_HOURS_SLOTS.length];
        displaced.client = { ...displaced.client, scheduledDay: destinationDay };
        destinationSlots.push(displaced);
      }
    }

    // Fill only genuine vacancies; an explicitly dated client must not be
    // pulled into a second day as a replacement call.
    const explicitlyScheduledCodes = new Set(explicitlyScheduled.map((client) => client.code));
    const callCounts = new Map<string, number>();
    Object.values(schedule).forEach((slots) => {
      slots.forEach((slot) => callCounts.set(slot.client.code, (callCounts.get(slot.client.code) || 0) + 1));
    });

    for (const day of operationalBusinessDays) {
      if (day < protectedThroughDay) continue;
      const daySlots = schedule[day] ||= [];
      const scheduledCodes = new Set(daySlots.map((slot) => slot.client.code));
      while (daySlots.length < dailyTarget) {
        const candidate = dailyEligibleClients
          .filter((client) => !explicitlyScheduledCodes.has(client.code) && !scheduledCodes.has(client.code))
          .sort((left, right) =>
            (callCounts.get(left.code) || 0) - (callCounts.get(right.code) || 0)
            || (priorityIndex.get(left.code) || 0) - (priorityIndex.get(right.code) || 0)
          )[0];
        if (!candidate) break;

        const round = (callCounts.get(candidate.code) || 0) + 1;
        const label = round === 1
          ? '1ª Llamada (Reposición de agenda)'
          : `${round}ª Llamada (Seguimiento por mora)`;
        daySlots.push({
          client: { ...candidate, scheduledDay: day, callRound: round, callRoundLabel: label },
          scheduledDay: day,
          callRound: round,
          callRoundLabel: label,
          turnNumber: daySlots.length + 1,
          timeSlot: BUSINESS_HOURS_SLOTS[daySlots.length % BUSINESS_HOURS_SLOTS.length],
        });
        scheduledCodes.add(candidate.code);
        callCounts.set(candidate.code, round);
      }
    }

    Object.values(schedule).forEach((slots) => {
      slots.forEach((slot, index) => {
        slot.turnNumber = index + 1;
      });
    });
    const completedCodesByDate = new Map<string, Set<string>>();
    agentAuditRecords.forEach((record) => {
      if (!isCountableManagement(record)) return;
      const dateKey = getManagementScheduledDateKey(record);
      if (!dateKey || dateKey.slice(0, 7) !== selectedMonthKey) return;
      const codes = completedCodesByDate.get(dateKey) || new Set<string>();
      codes.add(record.clientCode.trim().toUpperCase());
      completedCodesByDate.set(dateKey, codes);
    });

    const explicitDateByCode = new Map(
      explicitlyScheduled.map((client) => {
        const scheduledDate = String(client.scheduledDate).slice(0, 10);
        const requestedDay = Number(scheduledDate.slice(8, 10));
        const normalizedDay = normalizeToBusinessDay(
          selectedYear,
          selectedMonth - 1,
          requestedDay,
          daysInMonth,
        );
        return [client.code, toDateKey(selectedYear, selectedMonth, normalizedDay)];
      }),
    );
    buildLatestExplicitRescheduleDates(agendaManagementRecords, selectedMonthKey)
      .forEach((date, code) => {
        if (date) explicitDateByCode.set(code, date);
        else explicitDateByCode.delete(code);
      });
    const plannedCallCounts = new Map<string, number>();
    Object.values(schedule).forEach((slots) => {
      slots.forEach((slot) => {
        plannedCallCounts.set(
          slot.client.code,
          (plannedCallCounts.get(slot.client.code) || 0) + 1,
        );
      });
    });
    const managementDatesByCode = new Map<string, string[]>();
    agentAuditRecords.forEach((record) => {
      if (!isCountableManagement(record)) return;
      const managementDate = getManagementScheduledDateKey(record);
      if (!managementDate || managementDate.slice(0, 7) !== selectedMonthKey) return;
      const code = record.clientCode.trim().toUpperCase();
      const dates = managementDatesByCode.get(code) || [];
      dates.push(managementDate);
      managementDatesByCode.set(code, dates);
    });

    const topUpDay = (
      slots: ScheduledCallSlot[],
      dateKey: string,
      blocked: Set<string>,
      overdue: Set<string>,
    ) => {
      if (!isCurrentOrFutureMonth || dateKey < todayKey || slots.length >= dailyTarget) return slots;
      const dueReschedules: string[] = [];
      const blockedForDay = new Set([...blocked].map((code) => code.trim().toUpperCase()));
      explicitDateByCode.forEach((date, code) => {
        const normalized = code.trim().toUpperCase();
        if (date && date <= dateKey) dueReschedules.push(normalized);
        else if (date && date > dateKey) blockedForDay.add(normalized);
      });
      const priorityClients = prioritizedClients.filter((client) => {
        const code = client.code.trim().toUpperCase();
        return overdue.has(code) || dueReschedules.includes(code);
      });
      const composition = composeDailyAgenda([...dailyEligibleClients, ...priorityClients].map((client) => ({
        code: client.code,
        daysArrears: client.daysArrears,
        totalDebt: client.totalDebt,
        debtVerified: client.debtVerified === true,
        hasManager: true,
      })), {
        target: dailyTarget,
        overduePromiseCodes: overdue,
        dueRescheduleCodes: dueReschedules,
        unavailableCodes: blockedForDay,
      });
      const present = new Set(slots.map((slot) => slot.client.code.trim().toUpperCase()));
      const next = [...slots];
      const dayNumber = Number(dateKey.slice(8, 10));
      for (const candidate of composition.selected) {
        if (next.length >= dailyTarget) break;
        if (present.has(candidate.code)) continue;
        const source = [...dailyEligibleClients, ...priorityClients]
          .find((client) => client.code.trim().toUpperCase() === candidate.code);
        if (!source) continue;
        const turnNumber = next.length + 1;
        const callRoundLabel = overdue.has(candidate.code)
          ? 'Seguimiento de promesa vencida'
          : dueReschedules.includes(candidate.code)
            ? 'Reprogramación programada'
            : 'Seguimiento por mora';
        next.push({
          client: { ...source, scheduledDay: dayNumber, callRound: 1, callRoundLabel },
          scheduledDay: dayNumber,
          callRound: 1,
          callRoundLabel,
          turnNumber,
          timeSlot: BUSINESS_HOURS_SLOTS[(turnNumber - 1) % BUSINESS_HOURS_SLOTS.length],
        });
        present.add(candidate.code);
      }
      return next;
    };

    const lastScheduledDay = daysInMonth;
    const completedAwareSchedule: Record<number, ScheduledCallSlot[]> = {};
    for (let day = 1; day <= lastScheduledDay; day++) {
      if (!isBusinessDayOfMonth(selectedYear, selectedMonth - 1, day)) {
        completedAwareSchedule[day] = [];
        continue;
      }
      const dateKey = toDateKey(selectedYear, selectedMonth, day);
      if (day >= PROMISE_FOLLOWUP_START_DAY) {
        const clientByCode = new Map(
          agentClients.map((client) => [client.code.trim().toUpperCase(), client]),
        );
        const completedCodes = completedCodesByDate.get(dateKey) || new Set<string>();
        // A SAN-verified unpaid promise is sufficient to restore an assigned
        // client to the late-month follow-up list.
        const overdueUnpaidPromiseCodes = buildOverdueUnpaidPromiseCodes(allMonthsPromiseRecords, dateKey);
        const promiseUnavailableCodes = buildPromiseUnavailableCodes(agendaManagementRecords, dateKey);
        overdueUnpaidPromiseCodes.forEach((code) => promiseUnavailableCodes.delete(code));
        const followUpCandidates = [
          ...dailyEligibleClients,
          ...includeVerifiedOverduePromiseCandidates(
            prioritizedClients,
            overdueUnpaidPromiseCodes,
          ),
          ...prioritizedClients.filter((client) => {
            const date = explicitDateByCode.get(client.code.trim().toUpperCase());
            return Boolean(date && date <= dateKey);
          }),
        ];
        const followUpCodes = buildLateMonthFollowUpCodes(
          followUpCandidates.map((client) => client.code),
          agendaManagementRecords,
          {
            dateKey,
            completedCodes,
            resolvedCodes: resolvedClientCodesThisMonth,
            unavailablePromiseCodes: promiseUnavailableCodes,
            overdueUnpaidPromiseCodes,
            uncontactedCodes: noSuccessfulContactCodes,
            explicitDateByCode,
          },
        );
        const dayCodes = [
          ...followUpCodes.filter((code) => !completedCodes.has(code))
            .slice(0, Math.max(0, dailyTarget - completedCodes.size)),
          ...completedCodes,
        ];
        const daySlots: ScheduledCallSlot[] = [];
        dayCodes.forEach((code, index) => {
          const client = clientByCode.get(code);
          if (!client) return;
          const isCompleted = completedCodes.has(code);
          const priorManagementCount = (managementDatesByCode.get(code) || [])
            .filter((managementDate) => managementDate < dateKey)
            .length;
          const isOverduePromise = overdueUnpaidPromiseCodes.has(code);
          const isUncontacted = noSuccessfulContactCodes.has(code);
          const callRoundLabel = isCompleted
            ? 'Gestión registrada'
            : isOverduePromise
              ? 'Seguimiento de promesa vencida'
              : isUncontacted
                ? 'Seguimiento sin contacto'
              : 'Seguimiento sin promesa';
          const scheduledClient = {
            ...client,
            scheduledDay: day,
            scheduledDate: dateKey,
            callRound: priorManagementCount + 1,
            callRoundLabel,
          };
          daySlots.push({
            client: scheduledClient,
            scheduledDay: day,
            callRound: priorManagementCount + 1,
            callRoundLabel,
            turnNumber: index + 1,
            timeSlot: BUSINESS_HOURS_SLOTS[index % BUSINESS_HOURS_SLOTS.length],
          });
        });
        if (isCurrentOrFutureMonth && dateKey >= todayKey && daySlots.length < dailyTarget) {
          const occupiedCodes = new Set(
            daySlots.map((slot) => slot.client.code.trim().toUpperCase()),
          );
          completedCodes.forEach((code) => occupiedCodes.add(code));
          const refillCandidates = selectDailyAgendaRefillCandidates(dailyEligibleClients, {
            target: dailyTarget,
            dateKey,
            currentCodes: occupiedCodes,
            unavailableCodes: new Set([
              ...resolvedClientCodesThisMonth,
              ...promiseUnavailableCodes,
              ...completedCodes,
            ]),
            completedDailySlotKeys,
            explicitDateByCode,
            plannedCallCounts,
            priorityIndex,
          });
          refillCandidates.forEach((candidate) => {
            const callRound = (managementDatesByCode.get(candidate.code) || [])
              .filter((managementDate) => managementDate < dateKey)
              .length + 1;
            const callRoundLabel = `${callRound}ª Llamada (Seguimiento por mora)`;
            const turnNumber = daySlots.length + 1;
            daySlots.push({
              client: {
                ...candidate,
                scheduledDay: day,
                scheduledDate: dateKey,
                callRound,
                callRoundLabel,
              },
              scheduledDay: day,
              callRound,
              callRoundLabel,
              turnNumber,
              timeSlot: BUSINESS_HOURS_SLOTS[(turnNumber - 1) % BUSINESS_HOURS_SLOTS.length],
            });
            plannedCallCounts.set(candidate.code, (plannedCallCounts.get(candidate.code) || 0) + 1);
          });
        }
        completedAwareSchedule[day] = topUpDay(
          daySlots,
          dateKey,
          new Set([...resolvedClientCodesThisMonth, ...promiseUnavailableCodes]),
          overdueUnpaidPromiseCodes,
        );
        continue;
      }
      const recordedCompletedCodes = completedCodesByDate.get(dateKey) || new Set<string>();
      const shouldRequireVerifiedBalance = selectedMonthKey > currentMonthKey
        || (selectedMonthKey === currentMonthKey && day > protectedThroughDay);
      const completedCodes = shouldRequireVerifiedBalance
        ? new Set(
          [...recordedCompletedCodes].filter((code) => invoiceEligibleSet.has(code)),
        )
        : recordedCompletedCodes;
      const pendingTarget = isCurrentOrFutureMonth
        ? Math.max(dailyTarget, completedCodes.size)
        : (schedule[day] || []).length;
      const protectedDay = day < protectedThroughDay;
      const promiseUnavailableCodes = buildPromiseUnavailableCodes(agendaManagementRecords, dateKey);
      const isCurrentOperationalDay = selectedMonthKey === currentMonthKey
        && day === protectedThroughDay
        && day <= OPERATIONAL_DAYS_MAX;
      const shouldPrioritizeFollowUps = isCurrentOrFutureMonth
        && day >= protectedThroughDay
        && day <= OPERATIONAL_DAYS_MAX;
      const overdueUnpaidPromiseCodes = shouldPrioritizeFollowUps
        ? buildOverdueUnpaidPromiseCodes(agendaManagementRecords, dateKey)
        : new Set<string>();
      overdueUnpaidPromiseCodes.forEach((code) => promiseUnavailableCodes.delete(code));
      const dateUnavailableCodes = new Set([
        ...resolvedClientCodesThisMonth,
        ...promiseUnavailableCodes,
      ]);
      const noContactPriorityCodes = shouldPrioritizeFollowUps
        ? new Set(
          Object.entries(schedule)
            .filter(([scheduledDay]) => Number(scheduledDay) <= day)
            .flatMap(([, slots]) => slots.map((slot) => slot.client.code.trim().toUpperCase()))
            .filter((code) =>
              noSuccessfulContactCodes.has(code)
              && !completedCodes.has(code),
            ),
        )
        : new Set<string>();
      const noPromiseFollowUpCodes = shouldPrioritizeFollowUps
        ? buildNoPromiseFollowUpCodes(agendaManagementRecords, dateKey)
        : new Set<string>();
      const priorityPlan = shouldPrioritizeFollowUps
        ? buildDailyAgendaPriorityPlan(
          authoritativeAgentClients.map((client) => client.code),
          agendaManagementRecords,
          {
            dateKey,
            explicitDateByCode,
            overdueUnpaidPromiseCodes,
            noSuccessfulContactCodes: noContactPriorityCodes,
            noPromiseFollowUpCodes,
            unavailableCodes: dateUnavailableCodes,
            protectStartedDay: isCurrentOperationalDay,
          },
        )
        : {
          codes: [] as string[],
          labelsByCode: new Map<string, string>(),
          overdueCodes: new Set<string>(),
        };
      const dueRescheduleCodes = [...explicitDateByCode.entries()]
        .filter(([, date]) => date && date <= dateKey)
        .map(([code]) => code);
      const priorityCodes = keepEligibleAgendaFollowUps(
        priorityPlan.codes,
        [
          ...dailyEligibleClients.map((client) => client.code),
          ...overdueUnpaidPromiseCodes,
          ...dueRescheduleCodes,
        ],
      );
      const priorityCodeSet = new Set(priorityCodes);
      const clientByCode = new Map(
        agentClients.map((client) => [client.code.trim().toUpperCase(), client]),
      );
      const prioritySlots = priorityCodes.flatMap((code, index) => {
        const client = clientByCode.get(code);
        if (!client) return [];
        const priorManagementCount = (managementDatesByCode.get(code) || [])
          .filter((managementDate) => managementDate < dateKey)
          .length;
        const completedPriorityLabel = priorityPlan.labelsByCode.get(code);
        const isOverduePromise = priorityPlan.overdueCodes.has(code)
          || completedPriorityLabel === 'Seguimiento de promesa vencida';
        const callRound = priorManagementCount + 1;
        const callRoundLabel = completedPriorityLabel || (
          isOverduePromise ? 'Seguimiento de promesa vencida' : 'Reprogramación programada'
        );
        return [{
          client: {
            ...client,
            scheduledDay: day,
            scheduledDate: dateKey,
            callRound,
            callRoundLabel,
          },
          scheduledDay: day,
          callRound,
          callRoundLabel,
          turnNumber: index + 1,
          timeSlot: BUSINESS_HOURS_SLOTS[index % BUSINESS_HOURS_SLOTS.length],
        }];
      });
      const routineSlots = isCurrentOrFutureMonth
        ? (schedule[day] || []).filter((slot) => {
          const code = slot.client.code.trim().toUpperCase();
          if (completedCodes.has(code)) return true;
          const explicitDate = explicitDateByCode.get(code);
          return !priorityCodeSet.has(code)
            && !dateUnavailableCodes.has(code)
            && (!explicitDate || explicitDate === dateKey);
        })
        : schedule[day] || [];
      const orderedDaySlots = shouldPrioritizeFollowUps
        ? [...prioritySlots, ...routineSlots]
        : routineSlots;
      const daySlots = protectedDay
        ? preserveCompletedDailySlots(orderedDaySlots, {
          target: pendingTarget,
          dateKey,
          completedCodes,
          resolvedCodes: new Set<string>(),
          completedDailySlotKeys: new Set<string>(),
        })
        : preserveCompletedDailySlots(orderedDaySlots, {
          target: pendingTarget,
          dateKey,
          completedCodes,
          resolvedCodes: dateUnavailableCodes,
          completedDailySlotKeys,
        });
      const dayCodes = new Set(
        daySlots.map((slot) => slot.client.code.trim().toUpperCase()),
      );
      completedCodes.forEach((code) => dayCodes.add(code));

      if (
        day >= protectedThroughDay
        && (isCurrentOrFutureMonth || day <= OPERATIONAL_DAYS_MAX)
        && dayCodes.size < pendingTarget
      ) {
        const unavailableCodes = new Set([
          ...resolvedClientCodesThisMonth,
          ...promiseUnavailableCodes,
          ...completedCodes,
        ]);
        const refillCandidates = selectDailyAgendaRefillCandidates(dailyEligibleClients, {
          target: pendingTarget,
          dateKey,
          currentCodes: dayCodes,
          unavailableCodes,
          completedDailySlotKeys,
          explicitDateByCode,
          plannedCallCounts,
          priorityIndex,
          priorityCodes: priorityCodeSet,
        });

        refillCandidates.forEach((candidate) => {
          const priorDates = new Set<string>();
          Object.entries(completedAwareSchedule).forEach(([scheduledDay, slots]) => {
            if (Number(scheduledDay) >= day) return;
            slots.forEach((slot) => {
              if (slot.client.code === candidate.code) {
                priorDates.add(toDateKey(selectedYear, selectedMonth, Number(scheduledDay)));
              }
            });
          });
          agentAuditRecords.forEach((record) => {
            const recordDateKey = getManagementScheduledDateKey(record);
            if (
              record.clientCode === candidate.code
              && isCountableManagement(record)
              && recordDateKey
              && recordDateKey < dateKey
            ) {
              priorDates.add(recordDateKey);
            }
          });
          const callRound = priorDates.size + 1;
          const callRoundLabel = callRound === 1
            ? '1ª Llamada (Reposición de agenda)'
            : `${callRound}ª Llamada (Seguimiento por mora)`;
          const turnNumber = daySlots.length + 1;
          daySlots.push({
            client: {
              ...candidate,
              scheduledDay: day,
              callRound,
              callRoundLabel,
            },
            scheduledDay: day,
            callRound,
            callRoundLabel,
            turnNumber,
            timeSlot: BUSINESS_HOURS_SLOTS[(turnNumber - 1) % BUSINESS_HOURS_SLOTS.length],
          });
          dayCodes.add(candidate.code);
          plannedCallCounts.set(candidate.code, (plannedCallCounts.get(candidate.code) || 0) + 1);
        });
      }

      completedAwareSchedule[day] = topUpDay(
        daySlots,
        dateKey,
        dateUnavailableCodes,
        overdueUnpaidPromiseCodes,
      );
    }

    return completedAwareSchedule;
  }, [prioritizedClients, monthlyAgendaEligibleCodes, monthlyAgendaHistoricalEligibleCodes, monthlyAgendaMoraByCode, agentAuditRecords, agendaManagementRecords, resolvedClientCodesThisMonth, completedDailySlotKeys, clientsPerDay, selectedMonthKey, selectedYear, selectedMonth, daysInMonth, currentMonthKey, todayParts.day, todayKey, successfulContactCodesThisMonth]);

  const daysDistribution = useMemo(() => {
    const weekdays = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const days: Array<{
      dayNumber: number;
      dateKey: string;
      dateStr: string;
      weekdayName: string;
      slots: ScheduledCallSlot[];
      clients: Client[];
      totalDebt: number;
      resolvedDebt: number;
      criticalCount: number;
      resolvedCount: number;
      managedCount: number;
      pendingCount: number;
      followUpCount: number;
    }> = [];

    // Only business days can carry an assignment or be selected for rescheduling.
    for (let d = 1; d <= daysInMonth; d++) {
      if (!isBusinessDayOfMonth(selectedYear, selectedMonth - 1, d)) continue;
      const dt = new Date(Date.UTC(selectedYear, selectedMonth - 1, d, 12));
      const wDayName = weekdays[dt.getUTCDay()];
      const dateKey = toDateKey(selectedYear, selectedMonth, d);
      const dayRecords = agentAuditRecords.filter((record) =>
        isCountableManagement(record) && getManagementScheduledDateKey(record) === dateKey
      );
      const managedCodes = new Set(dayRecords
        .map((record) => record.clientCode.trim().toUpperCase()));
      const plannedSlots = workloadSchedule[d] || [];
      const plannedCodes = new Set(plannedSlots.map((slot) => slot.client.code.trim().toUpperCase()));
      const managedOutsidePlanCount = [...managedCodes].filter((code) => !plannedCodes.has(code)).length;
      const daySlots = d >= PROMISE_FOLLOWUP_START_DAY
        ? plannedSlots
        : plannedSlots.slice(
          0,
          Math.max(0, Math.min(clientsPerDay, totalAssigned) - managedOutsidePlanCount),
        );
      const displayedSlots = buildDailyAgendaDisplaySlots(
        daySlots,
        dayRecords,
        clients.filter((client) => client.country === currentCountry),
        d,
      );
      const { managedCount, pendingCount } = getDailyAgendaDisplayCounts(displayedSlots);
      const dayClients = daySlots.map((s) => s.client);
      const totalDebt = dayClients.filter((c) => c.debtVerified !== false).reduce((sum, c) => sum + (c.totalDebt || 0), 0);
      const resolvedDebt = dayClients
        .filter((c) => c.state === 'Resuelto' && c.debtVerified !== false)
        .reduce((sum, c) => sum + (c.totalDebt || 0), 0);
      const criticalCount = dayClients.filter((c) => c.debtVerified !== false && c.daysArrears >= 90).length;
      const resolvedCount = dayClients.filter((c) => c.state === 'Resuelto').length;

      days.push({
        dayNumber: d,
        dateKey,
        dateStr: `${String(d).padStart(2, '0')} ${new Intl.DateTimeFormat('es-SV', {
          month: 'short',
          timeZone: 'UTC',
        }).format(dt).replace(/\./g, '')}`,
        weekdayName: wDayName,
        slots: daySlots,
        clients: dayClients,
        totalDebt,
        resolvedDebt,
        criticalCount,
        resolvedCount,
        managedCount,
        pendingCount,
        followUpCount: daySlots.filter((slot) => slot.callRound >= 2).length,
      });
    }

    return days;
  }, [workloadSchedule, selectedYear, selectedMonth, daysInMonth, agentAuditRecords, clients, currentCountry, clientsPerDay, totalAssigned]);

  const selectedDistributionIndex = daysDistribution.findIndex((day) => day.dayNumber === selectedDayOfMonth);
  const previousBusinessDay = daysDistribution[selectedDistributionIndex - 1];
  const nextBusinessDay = daysDistribution[selectedDistributionIndex + 1];
  const activeDayPlan = daysDistribution.find((day) => day.dayNumber === selectedDayOfMonth);
  const selectedDayRecords = agentAuditRecords.filter((record) => getRecordDateKey(record) === selectedDayKey);
  const getComplianceDate = (record: GestionAuditRecord) => {
    return getManagementScheduledDateKey(record);
  };
  const periodAuditRecords = agentAuditRecords.filter((record) => {
    if (!isComplianceEligibleManagement(record)) return false;
    const complianceDate = getComplianceDate(record);
    if (!complianceDate || complianceDate > todayKey || complianceDate.slice(0, 7) !== selectedMonthKey) return false;
    if (selectedPeriod === 'hoy') return complianceDate === selectedDayKey;
    if (selectedPeriod === 'semana') {
      return complianceDate >= selectedWeekStartKey && complianceDate <= shiftDateKey(selectedWeekStartKey, 6);
    }
    return true;
  });
  const weeklyRecordCounts = weekDateKeys.map((dateKey) => {
    if (dateKey > todayKey || dateKey.slice(0, 7) !== selectedMonthKey) return 0;
    return new Set(agentAuditRecords
      .filter((record) => isComplianceEligibleManagement(record) && getComplianceDate(record) === dateKey)
      .map((record) => record.clientCode)).size;
  });
  const weeklyAgreementCounts = weekDateKeys.map((dateKey) => {
    if (dateKey > todayKey || dateKey.slice(0, 7) !== selectedMonthKey) return 0;
    return new Set(agentAuditRecords.filter((record) => {
          if (!isComplianceEligibleManagement(record) || getComplianceDate(record) !== dateKey) return false;
          const agreement = (record.agreement || '').toLocaleLowerCase();
          return agreement === 'promesa de pago';
        }).map((record) => record.clientCode)).size;
  });
  const maxWeeklyRecordCount = Math.max(1, ...weeklyRecordCounts);
  const maxWeeklyAgreementCount = Math.max(1, ...weeklyAgreementCounts);
  const dailyContactStats = weekDays.map((day, idx) => ({
    day,
    count: weeklyRecordCounts[idx],
    x: 28 + idx * 50,
    y: 110 - (weeklyRecordCounts[idx] / maxWeeklyRecordCount) * 75,
  }));
  const dailyAgreementStats = weekDays.map((day, idx) => ({
    day,
    count: weeklyAgreementCounts[idx],
    x: 28 + idx * 50,
    y: 110 - (weeklyAgreementCounts[idx] / maxWeeklyAgreementCount) * 75,
  }));
  const totalWeeklyAgreements = weeklyAgreementCounts.reduce((sum, count) => sum + count, 0);
  const contactLinePath = dailyContactStats.map((d, i) => `${i === 0 ? 'M' : 'L'} ${d.x} ${d.y}`).join(' ');
  const contactAreaPath = `${contactLinePath} L 328 110 L 28 110 Z`;
  const agreementLinePath = dailyAgreementStats.map((d, i) => `${i === 0 ? 'M' : 'L'} ${d.x} ${d.y}`).join(' ');
  const agreementAreaPath = `${agreementLinePath} L 328 110 L 28 110 Z`;
  const selectedDayManagedRecords = useMemo(
    () => agentAuditRecords.filter((record) =>
      isCountableManagement(record) && getComplianceDate(record) === selectedDayKey
    ),
    [agentAuditRecords, selectedDayKey],
  );
  const selectedDayCompletionRecords = useMemo(
    () => agentAuditRecords.filter((record) =>
      isComplianceEligibleManagement(record) && getComplianceDate(record) === selectedDayKey
    ),
    [agentAuditRecords, selectedDayKey],
  );
  const currentCountryClients = useMemo(
    () => clients.filter((client) => client.country === currentCountry),
    [clients, currentCountry],
  );
  const selectedDayAgendaComposition = useMemo(() => {
    if (!monthlyStateLoaded) return null;
    const dateKey = toDateKey(selectedYear, selectedMonth, selectedDayOfMonth);
    const overdue = buildOverdueUnpaidPromiseCodes(agendaManagementRecords, dateKey);
    const explicitDates = buildLatestExplicitRescheduleDates(agendaManagementRecords, selectedMonthKey);
    const dueReschedules: string[] = [];
    const blocked = new Set(resolvedClientCodesThisMonth);
    explicitDates.forEach((date, code) => {
      if (date && date <= dateKey) dueReschedules.push(code);
      else if (date && date > dateKey) blocked.add(code);
    });
    buildPromiseUnavailableCodes(agendaManagementRecords, dateKey).forEach((code) => {
      if (!overdue.has(code)) blocked.add(code);
    });
    const assignedCodes = new Set(monthlyAssignedClientCodes.map((code) => code.trim().toUpperCase()));
    return composeDailyAgenda(currentCountryClients.map((client) => ({
      code: client.code,
      daysArrears: client.daysArrears,
      totalDebt: client.totalDebt,
      debtVerified: client.debtVerified === true,
      hasManager: Boolean(
        client.assignedAgentId
        || client.isFixedAssignment
        || (client.assignedAgentIds || []).length
        || assignedCodes.has(client.code.trim().toUpperCase())
      ),
    })), {
      target: clientsPerDay,
      overduePromiseCodes: overdue,
      dueRescheduleCodes: dueReschedules,
      unavailableCodes: blocked,
    });
  }, [
    monthlyStateLoaded,
    selectedYear,
    selectedMonth,
    selectedDayOfMonth,
    agendaManagementRecords,
    selectedMonthKey,
    resolvedClientCodesThisMonth,
    monthlyAssignedClientCodes,
    currentCountryClients,
    clientsPerDay,
  ]);
  const liveDisplayedDaySlots = useMemo(
    () => buildDailyAgendaDisplaySlots(
      activeDayPlan?.slots || [],
      selectedDayManagedRecords,
      currentCountryClients,
      selectedDayOfMonth,
    ),
    [activeDayPlan?.slots, selectedDayManagedRecords, currentCountryClients, selectedDayOfMonth],
  );
  const displayedDaySlots: DailyAgendaDisplaySlot[] = monthlyStateLoaded ? liveDisplayedDaySlots : [];
  const todayResolvedSlots = monthlyStateLoaded
    ? new Set(selectedDayCompletionRecords.map((record) => record.clientCode)).size
    : 0;
  const todayPendingSlots = displayedDaySlots.filter((slot) => !slot.management).length;
  const dailyProgress = calculateDailyAgendaProgress(
    todayResolvedSlots,
    displayedDaySlots.length,
    dailyQuota,
    Boolean(activeDayPlan),
  );
  const todayGoal = activeDayPlan ? dailyProgress.goal : 0;
  const dailyQuotaShortfall = activeDayPlan ? dailyProgress.shortfall : 0;
  const todayDailyPct = activeDayPlan ? dailyProgress.percentage : 0;
  const summaryRecords = selectedPeriod === 'hoy' ? selectedDayCompletionRecords : periodAuditRecords;
  const summaryClientCount = new Set(summaryRecords.map((record) => record.clientCode)).size;
  const summaryProgressCount = selectedPeriod === 'hoy' ? todayResolvedSlots : summaryRecords.length;
  const summaryGoal = selectedPeriod === 'hoy' ? todayGoal : periodGoal;
  const monthlyManagedClientCount = new Set(periodAuditRecords.map((record) => record.clientCode)).size;
  const summaryProgress = selectedPeriod === 'mes'
    ? totalAssigned > 0
      ? Number(((monthlyManagedClientCount / totalAssigned) * 100).toFixed(1))
      : 0
    : summaryGoal > 0
      ? Number(((summaryProgressCount / summaryGoal) * 100).toFixed(1))
      : 0;
  const summaryProgressLabel = selectedPeriod === 'mes'
    ? `${monthlyManagedClientCount} / ${totalAssigned} con gestión`
    : summaryGoal > 0
      ? `${summaryProgressCount} / ${summaryGoal}`
      : 'Sin meta operativa';
  const summaryProgressDescription = selectedPeriod === 'mes'
    ? `${monthlyManagedClientCount} de ${totalAssigned} clientes con gestión en ${currentMonthLabel}`
    : summaryGoal > 0
      ? `Meta del periodo: ${summaryGoal} gestiones`
      : 'Fuera de la meta fija del 1 al 21';
  const selectDayForSummary = (day: number) => {
    setSelectedDayOfMonth(day);
    setSelectedPeriod('hoy');
    onSelectedDayChange?.(toDateKey(selectedYear, selectedMonth, day));
  };
  const selectMonth = (monthKey: string) => {
    const [year, month] = monthKey.split('-').map(Number);
    const requestedDay = monthKey === currentMonthKey ? todayParts.day : 1;
    const nextDay = normalizeToBusinessDay(
      year,
      month - 1,
      requestedDay,
      new Date(year, month, 0).getDate(),
    );
    setSelectedMonthKey(monthKey);
    setSelectedDayOfMonth(nextDay);
    setSelectedPeriod(monthKey === currentMonthKey ? 'hoy' : 'mes');
    onSelectedDayChange?.(toDateKey(year, month, nextDay));
  };
  const goToToday = () => {
    setSelectedMonthKey(currentMonthKey);
    setSelectedDayOfMonth(todaySelectionDay);
    setSelectedPeriod('hoy');
    onSelectedDayChange?.(toDateKey(todayParts.year, todayParts.month, todaySelectionDay));
  };

  const findSlotGestion = (slot: DailyAgendaDisplaySlot) => {
    if (slot.management) return slot.management;
    const managementForDay = managementByClientDate.get(
      `${slot.client.country}:${slot.client.code.trim().toUpperCase()}:${selectedDayKey}`,
    );
    if (managementForDay) return managementForDay;
    const clientRecords = selectedDayCompletionRecords.filter((record) => record.clientCode === slot.client.code);
    return clientRecords.find((record) =>
      record.callRoundLabel && slot.callRoundLabel && record.callRoundLabel === slot.callRoundLabel
    ) || clientRecords[0];
  };

  const getClientGestionDate = (client: Client) => {
    const belongsToSelectedAgendaDay = activeDayPlan?.slots.some(
      (slot) => slot.client.code === client.code && slot.client.country === client.country,
    );
    if (activeTab === 'lista-gestion' && belongsToSelectedAgendaDay) return selectedDayKey;

    const plannedDay = daysDistribution.find((day) =>
      day.slots.some((slot) => slot.client.code === client.code && slot.client.country === client.country)
    );
    return plannedDay?.dateKey
      || (client.scheduledDate?.startsWith(selectedMonthKey) ? client.scheduledDate : todayKey);
  };

  const getManagementForClientDate = (client: Client, scheduledDate: string) => (
    managementByClientDate.get(
      `${client.country}:${client.code.trim().toUpperCase()}:${scheduledDate}`,
    )
  );

  const managementAttemptsByCode = new Map<string, number>();
  new Map(agentAuditRecords
    .filter((record) => record.aiVerdict !== 'Inválida' && !record.agentName?.includes('compañera'))
    .map((record) => [record.id, record])).forEach((record) => {
    const code = record.clientCode.trim().toUpperCase();
    managementAttemptsByCode.set(code, (managementAttemptsByCode.get(code) || 0) + 1);
  });
  const canEscalateClient = (client: Client) =>
    !readOnly && (managementAttemptsByCode.get(client.code.trim().toUpperCase()) || 0) >= 2;
  const escalateClient = async (client: Client) => {
    const code = client.code.trim().toUpperCase();
    const reason = window.prompt(
      `¿Por qué escalas a ${client.name} (${code})? Se enviará al administrador.`,
      '',
    );
    if (reason === null) return;
    setEscalatingCode(code);
    setEscalationMessage('');
    try {
      const response = await authenticatedApiFetch('/api/cartera?action=escalados', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operacion: 'escalar', pais: currentCountry, codigo_cliente: code, motivo: reason }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.success) throw new Error(payload.message || 'No se pudo escalar el cliente.');
      setEscalatedCodes((current) => new Set([...current, code]));
      setEscalationMessage(`${code} fue escalado al administrador.`);
    } catch (error) {
      setEscalationMessage(error instanceof Error ? error.message : 'No se pudo escalar el cliente.');
    } finally {
      setEscalatingCode('');
    }
  };
  const renderEscalateButton = (client: Client) => {
    const code = client.code.trim().toUpperCase();
    if (escalatedCodes.has(code)) {
      return (
        <span className="inline-flex items-center px-2.5 py-1 rounded-lg text-[11px] font-bold text-red-200 bg-red-950/70 border border-red-800/70">
          Escalado
        </span>
      );
    }
    if (!canEscalateClient(client)) return null;
    return (
      <button
        type="button"
        disabled={escalatingCode === code}
        onClick={() => void escalateClient(client)}
        title={`${managementAttemptsByCode.get(code)} intentos de gestión`}
        className="px-3 py-1.5 rounded-lg text-xs font-bold text-white bg-red-600 hover:bg-red-500 shadow-md shadow-red-700/30 transition-all cursor-pointer disabled:opacity-60"
      >
        {escalatingCode === code ? 'Escalando…' : 'Escalar'}
      </button>
    );
  };

  const openGestionForClient = (client: Client, generalPortfolio = false) => {
    if (!monthlyStateLoaded) return;
    const clientCode = client.code.trim().toUpperCase();
    if (
      generalPortfolio
      && (
        !generalPortfolioManagementBlocksVerified
        || generalManagementBlockReasonByCode.get(clientCode)
      )
    ) return;
    const scheduledDate = generalPortfolio ? todayKey : getClientGestionDate(client);
    const existingDayManagement = generalPortfolio
      ? undefined
      : getManagementForClientDate(client, scheduledDate)
        || (activeTab === 'mi-cartera' && selectedMonthKey === currentMonthKey
          ? getManagementForClientDate(client, todayKey)
          : undefined);
    if (existingDayManagement) {
      setViewingGestion(existingDayManagement);
      return;
    }
    const managementHistory: ClientManagementHistoryItem[] = mergeAgentManagementHistory(
      serverManagedAuditRecords,
      client.country,
      client.code,
      selectedMonthKey,
    );
    const latestPromise = agentAuditRecords
      .filter((record) =>
        record.country === client.country
        && record.clientCode.trim().toUpperCase() === client.code.trim().toUpperCase()
        && (
          record.agreement === 'Promesa de Pago'
          || record.agreement === 'Negociación de Cuotas'
        )
        && Boolean(record.deadlineDate)
      )
      .sort((left, right) =>
        (Date.parse(right.timestamp || '') || 0) - (Date.parse(left.timestamp || '') || 0)
      )[0];
    onOpenGestionModal({
      ...client,
      managementHistory,
      portfolioDateForGestion: scheduledDate,
      managementOrigin: generalPortfolio ? 'general-portfolio' : undefined,
      paymentPromiseForVerification: latestPromise
        ? {
            promiseDate: String(latestPromise.deadlineDate),
            status: String(latestPromise.dynamicValues?.promiseVerificationStatus || ''),
          }
        : undefined,
    });
  };

  // Filtered daily slots for the selected day
  const filteredDailySlots = displayedDaySlots.filter((slot) => {
    const c = slot.client;
    const isRegistered = Boolean(findSlotGestion(slot));
    const rowState = isRegistered ? 'Gestionado' : 'Pendiente';
    if (dailyStateFilter !== 'TODOS' && rowState !== dailyStateFilter) return false;
    if (dailySearchTerm.trim()) {
      const q = dailySearchTerm.toLowerCase();
      const matchName = c.name?.toLowerCase().includes(q);
      const matchCode = c.code?.toLowerCase().includes(q);
      const matchPhone = c.phone1?.toLowerCase().includes(q) || c.celular?.toLowerCase().includes(q);
      const matchRound = slot.callRoundLabel?.toLowerCase().includes(q);
      if (!matchName && !matchCode && !matchPhone && !matchRound) return false;
    }
    return true;
  });

  // Use the same verified eligibility snapshot as the daily agenda.
  const portfolioClients = selectedMonthKey >= currentMonthKey
    ? monthlyStateLoaded
      ? filterAgendaClientsByInvoiceEligibility(
        agentClients,
        monthlyAgendaEligibleCodes,
        monthlyAgendaMoraByCode,
        { selectedMonthKey, currentMonthKey },
      ).filter((client) =>
        client.debtVerified !== false
        && Number.isFinite(Number(client.totalDebt))
        && Number(client.totalDebt) > 0
        && Number.isFinite(Number(client.daysArrears))
        && Number(client.daysArrears) > 0
      )
      : []
    : agentClients;
  const filterPortfolioClients = (source: Client[]) => source.filter((c) => {
    if (selectedRangeFilter !== 'TODOS' && (c.debtVerified === false || c.moraRange !== selectedRangeFilter)) return false;
    if (stateFilter !== 'TODOS' && c.state !== stateFilter) return false;
    if (priorityFilter !== 'TODOS' && c.priority !== priorityFilter) return false;
    if (searchTerm.trim() !== '') {
      const q = searchTerm.toLowerCase();
      const matchName = c.name?.toLowerCase().includes(q);
      const matchCode = c.code?.toLowerCase().includes(q);
      const matchPhone = c.phone1?.toLowerCase().includes(q) || c.celular?.toLowerCase().includes(q);
      if (!matchName && !matchCode && !matchPhone) return false;
    }
    return true;
  });
  const filteredClients = filterPortfolioClients(portfolioClients);

  const handleExportXLSX = (tipo: 'diario' | 'acuerdos' | 'no_contactados') => {
    setIsExportMenuOpen(false);
    let exportData = filteredClients;
    let filename = `Reporte_${tipo}_${agent.name.replace(/\s+/g, '_')}_${new Date().toISOString().split('T')[0]}.xlsx`;

    if (tipo === 'acuerdos') {
      exportData = filterPortfolioClients(agentClients).filter((c) => c.state === 'Resuelto');
    } else if (tipo === 'no_contactados') {
      exportData = filteredClients.filter((c) => c.state === 'No Contactado');
    }

    const headers = [
      'Código Cliente',
      'Nombre Cliente',
      'País',
      'Días Mora',
      'Rango Mora',
      'Deuda Total',
      'Última Gestión',
      'Tipo Gestión',
      'Estado',
      'Prioridad',
      'Teléfono',
      'Celular',
      'Gestor Comercial',
    ];

    const countryLabel = currentCountry === 'SV' ? 'El Salvador' : 'Guatemala';
    const currencyFormat = currentCountry === 'SV' ? '$ #,##0.00' : 'Q #,##0.00';

    const rows = exportData.map((c) => [
      c.code,
      c.name,
      countryLabel,
      c.debtVerified === false ? 'Pendiente de consultar en SAN' : Number(c.daysArrears || 0),
      c.debtVerified === false ? 'Pendiente de consultar en SAN' : c.moraRange || '0-30',
      c.debtVerified === false ? 'Pendiente de consultar en SAN' : Number(c.totalDebt || 0),
      c.lastManagementDate || '',
      c.lastManagementType || '',
      c.state || 'Pendiente',
      c.priority || 'Normal',
      c.phone1 || c.celular || '',
      c.celular || '',
      c.salesManager || '',
    ]);

    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    ws['!freeze'] = { ySplit: 1 };
    ws['!autofilter'] = { ref: 'A1:M1' };
    ws['!cols'] = [
      { wch: 15 },
      { wch: 40 },
      { wch: 15 },
      { wch: 12 },
      { wch: 18 },
      { wch: 18 },
      { wch: 28 },
      { wch: 20 },
      { wch: 18 },
      { wch: 15 },
      { wch: 18 },
      { wch: 18 },
      { wch: 30 },
    ];

    const darkHeaderStyle = {
      fill: { fgColor: { rgb: '1F2937' } },
      font: { bold: true, color: { rgb: 'FFFFFF' }, name: 'Calibri' },
      alignment: { vertical: 'center', horizontal: 'center', wrapText: true },
      border: {
        top: { style: 'thin', color: { rgb: 'D1D5DB' } },
        bottom: { style: 'thin', color: { rgb: 'D1D5DB' } },
        left: { style: 'thin', color: { rgb: 'D1D5DB' } },
        right: { style: 'thin', color: { rgb: 'D1D5DB' } },
      },
    } as const;

    headers.forEach((_, index) => {
      const cellRef = XLSX.utils.encode_cell({ r: 0, c: index });
      const cell = ws[cellRef];
      if (cell) {
        cell.s = darkHeaderStyle;
      }
    });

    const lastRowIndex = rows.length + 1;
    for (let r = 1; r < lastRowIndex; r += 1) {
      for (let c = 0; c < 13; c += 1) {
        const cellRef = XLSX.utils.encode_cell({ r, c });
        const cell = ws[cellRef];
        if (!cell) continue;

        if (c === 3) {
          cell.t = 'n';
          cell.z = '#,##0';
        }
        if (c === 5) {
          cell.t = 'n';
          cell.z = currencyFormat;
          cell.s = { numFmt: currencyFormat, alignment: { wrapText: true } };
        }
        if (c === 6 || c === 7 || c === 10 || c === 11) {
          cell.s = { alignment: { wrapText: true } };
        }
        if (c === 0 || c === 1 || c === 2 || c === 7 || c === 8 || c === 9 || c === 12) {
          cell.s = { ...(cell.s || {}), alignment: { wrapText: true, vertical: 'center' } };
        }
      }
    }

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, ws, 'Reporte');
    XLSX.writeFile(workbook, filename);
  };

  const getDailyReportRows = () => buildDailyAgendaReportRows(
    displayedDaySlots,
    currentCountry === 'SV' ? 'El Salvador' : 'Guatemala',
  );

  const handleExportDailyXLSX = () => {
    const reportRows = getDailyReportRows();
    if (reportRows.length === 0) return;

    const worksheet = XLSX.utils.json_to_sheet(reportRows);
    const headers = Object.keys(reportRows[0]);
    worksheet['!freeze'] = { ySplit: 1 };
    worksheet['!autofilter'] = {
      ref: `A1:${XLSX.utils.encode_col(headers.length - 1)}${reportRows.length + 1}`,
    };
    worksheet['!cols'] = headers.map((header) => ({
      wch: Math.min(38, Math.max(12, header.length + 4)),
    }));

    const balanceIndex = headers.indexOf('Saldo SAN');
    if (balanceIndex >= 0) {
      for (let rowIndex = 1; rowIndex <= reportRows.length; rowIndex += 1) {
        const cellRef = XLSX.utils.encode_cell({ r: rowIndex, c: balanceIndex });
        const cell = worksheet[cellRef];
        if (!cell || typeof cell.v !== 'number') continue;
        cell.t = 'n';
        cell.z = currentCountry === 'GT' ? '"Q" #,##0.00' : '"$" #,##0.00';
      }
    }

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Gestión del día');
    const safeAgentName = agent.name.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '');
    XLSX.writeFile(workbook, `Gestion_${safeAgentName}_${selectedDayKey}.xlsx`);
  };

  const handlePrintDailyPdf = () => {
    const reportRows = getDailyReportRows();
    if (reportRows.length === 0) return;

    const selectedDate = new Date(Date.UTC(selectedYear, selectedMonth - 1, selectedDayOfMonth, 12));
    const dateLabel = new Intl.DateTimeFormat('es-SV', {
      day: '2-digit',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(selectedDate);
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      window.alert('El navegador bloqueó la ventana de impresión. Permite las ventanas emergentes para descargar el PDF.');
      return;
    }
    printWindow.opener = null;
    printWindow.document.open();
    printWindow.document.write(createDailyAgendaPrintHtml(reportRows, {
      agentName: agent.name,
      countryLabel: currentCountry === 'SV' ? 'El Salvador' : 'Guatemala',
      dateLabel,
      dateKey: selectedDayKey,
    }));
    printWindow.document.close();
    window.setTimeout(() => {
      if (printWindow.closed) return;
      printWindow.focus();
      printWindow.print();
    }, 250);
  };

  return (
    <div className="space-y-8">
      {/* ---------------- SLIDE 3: EL AGENTE: PANEL DE CONTROL DIARIO ---------------- */}
      <section id="inicio" className="glass-panel rounded-2xl p-6 sm:p-8">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <div className="text-xs font-semibold text-blue-400 uppercase tracking-wider mb-1 flex items-center gap-2">
              <span>Operación · {currentMonthLabel} · {agent.name} ({agent.country === 'SV' ? '🇸🇻 El Salvador' : '🇬🇹 Guatemala'})</span>
              {agent.pbxExtension && (
                <span className="font-mono text-[11px] text-blue-300 bg-blue-950/60 px-2 py-0.5 rounded border border-blue-800/40">
                  PBX: {agent.pbxExtension}
                </span>
              )}
            </div>
            <h2 className="text-2xl font-bold tracking-tight text-white">Resumen de gestión</h2>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-slate-400">
              <span>Mes</span>
              <select
                value={selectedMonthKey}
                onChange={(event) => selectMonth(event.target.value)}
                className="px-3 py-2 rounded-xl glass-input bg-slate-900 text-slate-100 capitalize"
                aria-label="Mes de la agenda y el resumen"
              >
                {monthOptions.map((option) => (
                  <option key={option.key} value={option.key}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-400">
              <span>Periodo</span>
              <select
                value={selectedPeriod}
                onChange={(event) => setSelectedPeriod(event.target.value as 'hoy' | 'semana' | 'mes')}
                className="px-3 py-2 rounded-xl glass-input bg-slate-900 text-slate-100"
                aria-label="Periodo del resumen"
              >
                <option value="hoy">{selectedDayKey === todayKey ? 'Hoy' : 'Día seleccionado'}</option>
                <option value="semana">{selectedMonthKey === currentMonthKey ? 'Esta semana' : 'Semana del día seleccionado'}</option>
                <option value="mes">{selectedMonthKey === currentMonthKey ? 'Este mes' : currentMonthLabel}</option>
              </select>
            </label>
          </div>

          {/* Export Dropdown Button matching Slide 3 exactly */}
          <div className="relative">
            <button
              onClick={() => setIsExportMenuOpen(!isExportMenuOpen)}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-800/90 hover:bg-slate-700/90 text-slate-100 text-xs font-semibold border border-slate-700/80 shadow-lg shadow-black/30 transition-all cursor-pointer"
            >
              <Download className="w-4 h-4 text-blue-400" />
              <span>Descargar Excel: Reporte Diario / Acuerdos / No Contactados</span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 ml-1" />
            </button>

            {isExportMenuOpen && (
              <div className="absolute right-0 mt-2 w-72 rounded-xl bg-slate-900 border border-slate-700 shadow-2xl p-1.5 z-30">
                <button
                  onClick={() => handleExportXLSX('diario')}
                  className="w-full text-left px-3.5 py-2.5 rounded-lg text-xs font-medium text-slate-200 hover:bg-blue-600 hover:text-white transition-colors flex items-center gap-2.5"
                >
                  <FileSpreadsheet className="w-4 h-4 text-emerald-400" />
                  <div>
                    <div className="font-semibold">Reporte Diario Completo</div>
                    <div className="text-[11px] text-slate-400 group-hover:text-blue-100">
                      Exporta todos los {filteredClients.length} clientes asignados
                    </div>
                  </div>
                </button>
                <button
                  onClick={() => handleExportXLSX('acuerdos')}
                  className="w-full text-left px-3.5 py-2.5 rounded-lg text-xs font-medium text-slate-200 hover:bg-blue-600 hover:text-white transition-colors flex items-center gap-2.5"
                >
                  <CheckCircle2 className="w-4 h-4 text-blue-400" />
                  <div>
                    <div className="font-semibold">Acuerdos y Pagos Cerrados</div>
                    <div className="text-[11px] text-slate-400">Clientes con gestión resuelta</div>
                  </div>
                </button>
                <button
                  onClick={() => handleExportXLSX('no_contactados')}
                  className="w-full text-left px-3.5 py-2.5 rounded-lg text-xs font-medium text-slate-200 hover:bg-blue-600 hover:text-white transition-colors flex items-center gap-2.5"
                >
                  <AlertCircle className="w-4 h-4 text-amber-400" />
                  <div>
                    <div className="font-semibold">No Contactados / Pendientes</div>
                    <div className="text-[11px] text-slate-400">Clientes que requieren reintento</div>
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>

        {!monthlyStateLoaded && (
          <div
            role={monthlyStateError ? 'alert' : 'status'}
            aria-live="polite"
            className={`mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
              monthlyStateError
                ? 'border-amber-700/50 bg-amber-950/30 text-amber-200'
                : 'border-slate-700/50 bg-slate-900/40 text-slate-300'
            }`}
          >
            {monthlyStateError ? (
              'No se pudo cargar la agenda. Usa Hardrefresh para intentarlo de nuevo.'
            ) : (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
                <span>Agenda cargando…</span>
              </>
            )}
          </div>
        )}

        {/* 3 Metric Cards + Circular Ring */}
        <div id="mi-cartera" className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
          {/* Card 1: agenda for the selected day, not the full portfolio */}
          <div className="glass-panel-subtle rounded-xl p-4 flex items-center gap-4 relative overflow-hidden border border-slate-800">
            <span className="absolute top-2 left-3 text-[10px] font-mono text-slate-500 font-bold">1</span>
            <div className="w-12 h-12 rounded-xl bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 shrink-0">
              <Users className="w-6 h-6" />
            </div>
            <div>
              <div className="text-xs font-medium text-slate-400">
                {selectedDayKey === todayKey ? 'Pendientes de hoy:' : 'Pendientes del día seleccionado:'}
              </div>
              <div className="text-2xl font-bold font-mono text-white tabular-nums">{todayPendingSlots}</div>
            </div>
          </div>

          {/* Card 2: Gestiones registradas en el periodo */}
          <div className="glass-panel-subtle rounded-xl p-4 flex items-center gap-4 relative overflow-hidden border border-slate-800">
            <span className="absolute top-2 left-3 text-[10px] font-mono text-slate-500 font-bold">2</span>
            <div className="w-12 h-12 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
              <PhoneCall className="w-6 h-6" />
            </div>
            <div>
              <div className="text-xs font-medium text-slate-400">
                Gestiones {selectedPeriod === 'hoy'
                  ? selectedDayKey === todayKey ? 'de hoy' : 'del día seleccionado'
                  : selectedPeriod === 'semana' ? 'de la semana' : 'del mes'}:
              </div>
                <div className="text-2xl font-bold font-mono text-white tabular-nums">
                  {monthlyStateLoaded ? summaryProgressCount : '—'}
                </div>
            </div>
          </div>

          {/* Card 3: Clientes con gestión en el periodo */}
          <div className="glass-panel-subtle rounded-xl p-4 flex items-center gap-4 relative overflow-hidden border border-slate-800">
            <span className="absolute top-2 left-3 text-[10px] font-mono text-slate-500 font-bold">3</span>
            <div className="w-12 h-12 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
              <Clock className="w-6 h-6" />
            </div>
            <div>
              <div className="text-xs font-medium text-slate-400">Clientes con gestión en el periodo:</div>
                <div className="text-2xl font-bold font-mono text-white tabular-nums">
                  {monthlyStateLoaded ? summaryClientCount : '—'}
                </div>
            </div>
          </div>

          {/* Card 4: avance real contra la meta configurada */}
          <div className="glass-panel-subtle rounded-xl p-4 flex items-center justify-between gap-3 border border-purple-500/30 bg-gradient-to-br from-purple-950/30 via-slate-900/90 to-slate-900 relative overflow-hidden">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-purple-400 animate-pulse"></span>
                <span className="text-[10px] font-bold text-purple-300 uppercase tracking-wider">
                  {selectedPeriod === 'mes'
                    ? 'Efectividad de cartera'
                    : `Progreso ${selectedPeriod === 'hoy'
                      ? selectedDayKey === todayKey ? 'de hoy' : 'del día seleccionado'
                      : 'de la semana'}`}
                </span>
                <span className="text-[10px] px-1.5 py-0.2 rounded bg-purple-950 text-purple-300 border border-purple-800 font-mono">
                  {monthlyStateLoaded ? summaryProgressLabel : 'Agenda cargando…'}
                </span>
              </div>
              <div className="text-3xl font-black font-mono text-transparent bg-clip-text bg-gradient-to-r from-purple-300 via-pink-300 to-emerald-400 tabular-nums">
                {!monthlyStateLoaded
                  ? '—'
                  : selectedPeriod === 'mes' || summaryGoal > 0
                    ? `${summaryProgress}%`
                    : '—'}
              </div>
              <div className="text-xs text-slate-400 font-mono">
                {monthlyStateLoaded ? summaryProgressDescription : 'Cargando datos de la agenda.'}
              </div>
            </div>

            <div className="relative w-16 h-16 shrink-0 flex items-center justify-center">
              <svg className="w-full h-full transform -rotate-90" viewBox="0 0 36 36">
                <path
                  className="text-slate-800"
                  strokeWidth="3.5"
                  stroke="currentColor"
                  fill="none"
                  d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
                />
                <path
                  className="text-purple-400"
                  strokeDasharray={`${Math.min(100, summaryProgress)}, 100`}
                  strokeWidth="3.5"
                  strokeLinecap="round"
                  stroke="currentColor"
                  fill="none"
                  d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
                />
              </svg>
              <div className="absolute text-[10px] font-bold text-purple-300">
                {summaryGoal > 0 && summaryProgress >= 100 ? '✓' : '↗'}
              </div>
            </div>
          </div>
        </div>

        {/* Charts Row: Tasa de contacto & Tasa de acuerdos (Slide 3) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-2 border-t border-slate-800/80">
          {/* Chart 1: Tasa de contacto */}
          <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-200">Gestiones registradas esta semana</h3>
                <div className="text-[11px] text-slate-400 mt-0.5">Conteo de registros con fecha real</div>
              </div>
              <span className="text-[11px] font-mono text-blue-400 font-medium">
                {weeklyRecordCounts.reduce((sum, count) => sum + count, 0)} gestiones
              </span>
            </div>
            
            {/* SVG Line Chart for Mon-Fri */}
            <div className="h-40 w-full relative">
              <svg className="w-full h-full" viewBox="0 0 400 120" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="contactGradient" x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.3" />
                    <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.0" />
                  </linearGradient>
                </defs>
                {/* Grid lines */}
                <line x1="0" y1="10" x2="400" y2="10" stroke="#334155" strokeWidth="0.5" strokeDasharray="3 3" />
                <line x1="0" y1="45" x2="400" y2="45" stroke="#334155" strokeWidth="0.5" strokeDasharray="3 3" />
                <line x1="0" y1="80" x2="400" y2="80" stroke="#334155" strokeWidth="0.5" strokeDasharray="3 3" />
                <line x1="0" y1="110" x2="400" y2="110" stroke="#334155" strokeWidth="0.8" />
                
                {/* Area and Line */}
                <path
                  d={contactAreaPath}
                  fill="url(#contactGradient)"
                />
                <path
                  d={contactLinePath}
                  fill="none"
                  stroke="#3b82f6"
                  strokeWidth="2.5"
                />
                
                {/* Data points */}
                {dailyContactStats.map((d) => (
                  <circle
                    key={d.day}
                    cx={d.x}
                    cy={d.y}
                    r={d.count > 0 ? 5 : 3.5}
                    fill={d.count > 0 ? '#60a5fa' : '#475569'}
                    stroke="#0f172a"
                    strokeWidth="2"
                  />
                ))}
              </svg>
            </div>
            
            <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-2 px-6">
              {dailyContactStats.map((d) => (
                <span key={d.day} className={d.count > 0 ? 'text-blue-400 font-bold' : ''}>
                  {d.day} ({d.count})
                </span>
              ))}
            </div>
          </div>

          {/* Chart 2: Tasa de acuerdos (esta semana) */}
          <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-200">Promesas y acuerdos esta semana</h3>
                <div className="text-[11px] text-slate-400 mt-0.5">Conteo de gestiones con acuerdo registrado</div>
              </div>
              <span className="text-[11px] font-mono text-amber-400 font-medium">{totalWeeklyAgreements} acuerdos</span>
            </div>

            {/* SVG Line Chart for Agreements */}
            <div className="h-40 w-full relative">
              <svg className="w-full h-full" viewBox="0 0 400 120" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="agreeGradient" x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stopColor="#f59e0b" stopOpacity="0.3" />
                    <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.0" />
                  </linearGradient>
                </defs>
                {/* Grid lines */}
                <line x1="0" y1="10" x2="400" y2="10" stroke="#334155" strokeWidth="0.5" strokeDasharray="3 3" />
                <line x1="0" y1="45" x2="400" y2="45" stroke="#334155" strokeWidth="0.5" strokeDasharray="3 3" />
                <line x1="0" y1="80" x2="400" y2="80" stroke="#334155" strokeWidth="0.5" strokeDasharray="3 3" />
                <line x1="0" y1="110" x2="400" y2="110" stroke="#334155" strokeWidth="0.8" />
                
                {/* Area and Line */}
                <path
                  d={agreementAreaPath}
                  fill="url(#agreeGradient)"
                />
                <path
                  d={agreementLinePath}
                  fill="none"
                  stroke="#f59e0b"
                  strokeWidth="2.5"
                />
                
                {/* Data points */}
                {dailyAgreementStats.map((d) => (
                  <circle
                    key={d.day}
                    cx={d.x}
                    cy={d.y}
                    r={d.count > 0 ? 5 : 3.5}
                    fill={d.count > 0 ? '#fbbf24' : '#475569'}
                    stroke="#0f172a"
                    strokeWidth="2"
                  />
                ))}
              </svg>
            </div>

            <div className="flex justify-between text-[11px] font-mono text-slate-400 mt-2 px-6">
              {dailyAgreementStats.map((d) => (
                <span key={d.day} className={d.count > 0 ? 'text-amber-400 font-bold' : ''}>
                  {d.day} ({d.count})
                </span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ---------------- NAVIGATION TABS: LISTA DE GESTIÓN DIARIA VS MI CARTERA ---------------- */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 p-2 rounded-2xl bg-slate-900/90 border border-slate-800 shadow-xl">
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <button
            type="button"
            onClick={() => setActiveTab('lista-gestion')}
            className={`flex-1 sm:flex-none flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              activeTab === 'lista-gestion'
                ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-lg shadow-blue-500/25'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
          >
            <CalendarDays className="w-4 h-4" />
            <span>{readOnly ? 'Gestión diaria del agente' : 'Mi Lista de Gestión Diaria (Días 1 al 21 y seguimientos)'}</span>
            <span className="px-2 py-0.5 rounded-full text-[10px] bg-blue-900/60 text-blue-200 border border-blue-700/50 font-mono">
              {`Hasta ${clientsPerDay}/día`}
            </span>
          </button>

          {!readOnly && (
          <button
            type="button"
            onClick={() => setActiveTab('mi-cartera')}
            className={`flex-1 sm:flex-none flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              activeTab === 'mi-cartera'
                ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-lg shadow-blue-500/25'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
          >
            <Wallet className="w-4 h-4" />
            <span>Mi Cartera Completa (General)</span>
            <span className="px-2 py-0.5 rounded-full text-[10px] bg-slate-800 text-slate-300 font-mono">
              {agentClients.length}
            </span>
          </button>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-400 font-mono w-full sm:w-auto justify-end px-3">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
          <span>Agenda 1–21 · seguimientos y promesas vencidas del 22 al cierre</span>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* VISTA 1: MI LISTA DE GESTIÓN DIARIA (DIVIDIDA EN LOS DÍAS 1 AL 22 DEL MES) */}
      {/* ========================================================================= */}
      {activeTab === 'lista-gestion' && (
        <section id="lista-gestion" className="glass-panel rounded-2xl p-6 sm:p-8 space-y-6 animate-fade-in">
          {escalationMessage && (
            <div className="rounded-xl border border-red-800/60 bg-red-950/40 px-4 py-3 text-xs font-semibold text-red-200">
              {escalationMessage}
            </div>
          )}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-md text-xs font-bold font-mono bg-blue-900/60 text-blue-300 border border-blue-700/50">
                  {currentMonthLabel}
                </span>
                <h2 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2">
                  <span>Lista de Gestión Diaria</span>
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-950/70 border border-emerald-800/60 text-emerald-400 font-semibold font-mono">
                    {clientsPerDay} Clientes/Día
                  </span>
                </h2>
              </div>
              <p className="text-xs text-slate-400 mt-1.5 max-w-3xl leading-relaxed">
                Se programan {clientsPerDay} gestiones por cada día hábil, sin repetir clientes dentro del día. Se priorizan mora, reprogramaciones y promesas vencidas; los cupos restantes se completan con saldos pendientes verificados. Se excluyen saldos cero y clientes resueltos.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleExportDailyXLSX}
                disabled={displayedDaySlots.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition-colors border border-emerald-800 bg-emerald-950/60 text-emerald-300 hover:bg-emerald-900/60 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Excel del día
              </button>
              <button
                type="button"
                onClick={handlePrintDailyPdf}
                disabled={displayedDaySlots.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition-colors border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Printer className="w-3.5 h-3.5" />
                PDF del día
              </button>
              <button
                type="button"
                onClick={goToToday}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all border ${
                  selectedDayOfMonth === todaySelectionDay
                    ? 'bg-blue-600 text-white border-blue-500 shadow-md shadow-blue-500/25'
                    : 'bg-slate-900 text-slate-300 border-slate-800 hover:bg-slate-800'
                }`}
              >
                {todaySelectionDay === todayParts.day ? 'Ir a Hoy' : 'Próximo día hábil'} ({todaySelectionDay} {new Intl.DateTimeFormat('es-SV', { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(todayParts.year, todayParts.month - 1, 15, 12))).replace(/\./g, '')})
              </button>
            </div>
          </div>

          {/* Daily KPIs Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800">
              <span className="text-[10px] text-slate-400 uppercase tracking-wider block">Día de Gestión</span>
              <div className="text-lg font-black font-mono text-white mt-1">
                {activeDayPlan?.dateStr || `${String(selectedDayOfMonth).padStart(2, '0')} ${currentMonthShort}`}
                <span className="text-xs text-blue-400 font-normal">({activeDayPlan?.weekdayName || selectedWeekdayLabel})</span>
              </div>
              <span className="text-[11px] text-slate-400">
                Día {selectedDayOfMonth} del mes
                {!activeDayPlan && <span className="text-amber-300"> · Día no hábil</span>}
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800">
              <span className="text-[10px] text-slate-400 uppercase tracking-wider block">Agenda del día seleccionado</span>
              <div className="text-lg font-black font-mono text-blue-400 mt-1">
                {monthlyStateLoaded ? displayedDaySlots.length : '—'} <span className="text-xs text-slate-400 font-normal">
                  {displayedDaySlots.length === 1 ? 'cliente' : 'clientes'}
                </span>
              </div>
              <span className="text-[11px] text-slate-400">
                <span className="text-emerald-300 font-semibold">{monthlyStateLoaded ? todayResolvedSlots : '—'} gestionados</span>
                {' · '}
                <span className="text-blue-300 font-semibold">{monthlyStateLoaded ? todayPendingSlots : '—'} pendientes</span>
                {activeDayPlan && (
                  <>
                    {' · '}
                    <span className={activeDayPlan.criticalCount > 0 ? 'text-red-400 font-semibold' : 'text-slate-400'}>
                      {activeDayPlan.criticalCount > 0 ? `${activeDayPlan.criticalCount} llamadas críticas` : 'Mora controlada'}
                    </span>
                    {activeDayPlan.followUpCount > 0 && (
                      <span className="text-amber-300 font-semibold"> · {activeDayPlan.followUpCount} seguimientos por mora</span>
                    )}
                  </>
                )}
              </span>
              {monthlyStateLoaded
                && activeDayPlan
                && selectedDayKey >= todayKey
                && !monthlyStateError
                && dailyQuotaShortfall > 0 && (
                  <span className="mt-1 block text-[10px] leading-tight text-amber-300">
                    Meta de {dailyQuota}: hay {displayedDaySlots.length} gestiones asignadas para este día.
                    Faltan {dailyQuotaShortfall}. No se duplican clientes ni se inventan gestiones.
                    {selectedDayAgendaComposition && (
                      <span className="block">
                        Candidatos: mora {selectedDayAgendaComposition.counts.mora}
                        {' · '}promesa vencida {selectedDayAgendaComposition.counts.overduePromise}
                        {' · '}reprogramación vencida {selectedDayAgendaComposition.counts.dueReschedule}
                        {' · '}al día excluidos {selectedDayAgendaComposition.counts.positiveBalanceWithoutMora}
                        . Excluidos: pagados o bloqueados {selectedDayAgendaComposition.counts.excludedPaid}
                        {' · '}saldo cero o desconocido {selectedDayAgendaComposition.counts.excludedZeroOrUnknownBalance}
                        {' · '}sin gestor {selectedDayAgendaComposition.counts.excludedNoManager}
                        {' · '}duplicados {selectedDayAgendaComposition.counts.excludedDuplicate}.
                      </span>
                    )}
                    {agendaEligibilityStats && (
                      <span className="block">
                        {agendaEligibilityStats.assignedClientCount !== null
                          ? `Cartera asignada: ${agendaEligibilityStats.assignedClientCount}. `
                          : ''}
                        Factura pendiente anterior: {agendaEligibilityStats.priorInvoiceClientCount}.
                        Mora positiva verificada: {agendaEligibilityStats.eligibleClientCount}.
                      </span>
                    )}
                    {agendaRefreshSummary && agendaRefreshSummary.attempted > 0 && agendaRefreshSummary.checked === 0 && (
                      <span className="block">
                        SAN está verificando {agendaRefreshSummary.attempted} clientes; la agenda se actualiza sola al terminar.
                      </span>
                    )}
                    {agendaRefreshSummary && agendaRefreshSummary.checked > 0 && (
                      <span className="block">
                        SAN verificó {agendaRefreshSummary.checked} de {agendaRefreshSummary.attempted};
                        {' '}no disponibles: {agendaRefreshSummary.unavailable}.
                      </span>
                    )}
                  </span>
                )}
            </div>

            <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800">
              <span className="text-[10px] text-slate-400 uppercase tracking-wider block">Monto a Cobrar del Día Seleccionado</span>
              <div className="text-lg font-black font-mono text-emerald-400 mt-1">
                {activeDayPlan
                  ? activeDayPlan.clients.every((c) => c.debtVerified === false)
                    ? 'Pendiente SAN'
                    : `$${activeDayPlan.totalDebt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                  : '—'}
              </div>
              <span className="text-[11px] text-slate-400">
                 {activeDayPlan
                   ? activeDayPlan.clients.every((c) => c.debtVerified === false)
                     ? 'Saldo pendiente de sincronizar'
                     : 'Suma de saldos SAP verificados'
                   : 'Sin monto de agenda'}
              </span>
            </div>

            {/* Card 4: Progreso de Hoy con Porcentaje Grande en la Esquina (Rendimiento del Agente) */}
            <div className="p-3.5 rounded-xl bg-gradient-to-br from-purple-950/50 via-slate-900/90 to-slate-900 border border-purple-500/40 shadow-lg shadow-purple-950/25 relative overflow-hidden flex flex-col justify-between">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[10px] text-purple-300 uppercase tracking-wider font-bold flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-purple-400 animate-pulse"></span>
                  Progreso del día seleccionado
                </span>
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                  todayDailyPct >= 100
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-600/60'
                    : todayDailyPct >= 50
                    ? 'bg-blue-950 text-blue-300 border-blue-600/60'
                    : 'bg-purple-950 text-purple-300 border-purple-700/60'
                }`}>
                  Rendimiento
                </span>
              </div>

              {/* PORCENTAJE GRANDE EN LA ESQUINA */}
              <div className="flex items-baseline justify-between mt-1.5">
                <div className="text-3xl sm:text-4xl font-black font-mono tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-purple-400 via-pink-300 to-emerald-400">
                  {monthlyStateLoaded && todayGoal > 0 ? `${todayDailyPct}%` : '—'}
                </div>
                <div className="text-right">
                  <span className="text-xs font-mono font-bold text-white">
                    {!monthlyStateLoaded
                      ? '—'
                      : activeDayPlan
                        ? todayGoal > 0
                          ? <>{todayResolvedSlots} <span className="text-slate-400 font-normal">/ {todayGoal}</span></>
                          : <>{todayResolvedSlots} <span className="text-slate-400 font-normal">registradas</span></>
                        : <>{todayResolvedSlots} <span className="text-slate-400 font-normal">registradas</span></>}
                  </span>
                  <span className="block text-[10px] text-slate-400">gestiones</span>
                </div>
              </div>

              {/* Barra de progreso */}
              <div className="mt-2 space-y-1">
                <div className="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
                  <div
                    style={{ width: `${activeDayPlan ? Math.min(100, Math.max(0, todayDailyPct)) : 0}%` }}
                    className={`h-full rounded-full transition-all duration-500 ${
                      todayDailyPct >= 100
                        ? 'bg-emerald-400'
                        : todayDailyPct >= 50
                        ? 'bg-blue-400'
                        : 'bg-gradient-to-r from-purple-400 to-pink-400'
                    }`}
                  ></div>
                </div>
                <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                  <span>{!monthlyStateLoaded
                    ? 'Agenda cargando…'
                    : activeDayPlan
                      ? todayGoal > 0
                        ? `${todayPendingSlots} restantes`
                        : selectedDayOfMonth >= PROMISE_FOLLOWUP_START_DAY
                          ? 'Sin seguimientos pendientes'
                          : 'Sin clientes elegibles'
                      : 'Sin agenda para este día'}</span>
                  <span className="text-purple-300 font-semibold">
                    {!monthlyStateLoaded
                      ? '—'
                      : activeDayPlan
                        ? todayGoal > 0
                          ? todayDailyPct >= 100 ? 'Trabajo asignado completo' : `${(100 - todayDailyPct).toFixed(1)}% pendiente`
                          : selectedDayOfMonth >= PROMISE_FOLLOWUP_START_DAY
                            ? 'Sin seguimientos pendientes'
                            : 'Sin asignaciones'
                        : 'No aplica'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Calendar shows business days for both the quota and late-month follow-up windows */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="font-semibold text-slate-300 flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-blue-400" />
                Seleccionar Día del Mes:
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => previousBusinessDay && selectDayForSummary(previousBusinessDay.dayNumber)}
                  disabled={!previousBusinessDay}
                  className="p-1 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  title="Día anterior"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="font-mono text-white font-bold">Día {selectedDayOfMonth} / {daysInMonth}</span>
                <button
                  type="button"
                  onClick={() => nextBusinessDay && selectDayForSummary(nextBusinessDay.dayNumber)}
                  disabled={!nextBusinessDay}
                  className="p-1 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  title="Día siguiente"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="overflow-x-auto pb-2 pt-1 flex items-center gap-2 no-scrollbar">
              {daysDistribution.map((day) => {
                const isSelected = selectedDayOfMonth === day.dayNumber;
                const hasCritical = day.criticalCount > 0;
                return (
                  <button
                    key={day.dayNumber}
                    type="button"
                    onClick={() => selectDayForSummary(day.dayNumber)}
                    disabled={!monthlyStateLoaded}
                    className={`shrink-0 flex flex-col items-center justify-between p-2.5 rounded-xl border transition-all cursor-pointer min-w-[76px] ${
                      isSelected
                        ? 'bg-gradient-to-b from-blue-600 to-indigo-700 text-white border-blue-400 shadow-lg shadow-blue-500/30 scale-105 z-10'
                        : hasCritical
                        ? 'bg-slate-900/90 text-slate-300 border-red-900/50 hover:border-red-700 hover:bg-slate-800'
                        : 'bg-slate-900/70 text-slate-400 border-slate-800 hover:border-slate-700 hover:text-white'
                    } disabled:cursor-not-allowed disabled:opacity-50`}
                  >
                    <span className="text-[10px] font-semibold uppercase tracking-wider">
                      {day.weekdayName}
                    </span>
                    <span className="text-base font-black font-mono my-0.5">
                      {day.dayNumber}
                    </span>
                    <span className="text-[10px] font-mono opacity-80">
                      {day.dateStr}
                    </span>

                    <div className="mt-1 pt-1 border-t border-white/10 w-full flex items-center justify-center gap-1 text-[9px] font-bold font-mono">
                      {hasCritical && (
                        <span className="w-1.5 h-1.5 rounded-full bg-red-400" title="Contiene clientes críticos" />
                      )}
                      <span>{monthlyStateLoaded ? `${day.pendingCount} pend.` : '—'}</span>
                      {monthlyStateLoaded && day.managedCount > 0 && (
                        <span className="text-emerald-300">· {day.managedCount} gest.</span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Daily Table Filters */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2">
            <div className="relative w-full sm:w-80">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder={`Buscar en llamadas del día ${selectedDayOfMonth}...`}
                value={dailySearchTerm}
                onChange={(e) => setDailySearchTerm(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl glass-input placeholder:text-slate-500 font-medium"
              />
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <select
                value={dailyStateFilter}
                onChange={(e) => setDailyStateFilter(e.target.value)}
                className="px-3 py-2 text-xs rounded-xl glass-input font-medium"
              >
                <option value="TODOS" className="bg-slate-900">Estado (Todos)</option>
                <option value="Pendiente" className="bg-slate-900">Pendiente</option>
                <option value="Gestionado" className="bg-slate-900">Gestionado</option>
              </select>

              <span className="text-xs text-slate-400 font-mono whitespace-nowrap">
                {filteredDailySlots.length} de {displayedDaySlots.length} clientes del día
              </span>
            </div>
          </div>

          {/* Daily Prioritized Table with Call Rounds (e.g. 1ª, 2ª Llamada) */}
          <div className="overflow-x-auto overflow-y-auto max-h-[560px] rounded-xl border border-slate-800 shadow-inner">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-slate-900 text-slate-300 uppercase tracking-wider font-semibold border-b border-slate-800 shadow-sm">
                <tr>
                  <th className="py-3.5 px-3 text-center font-mono w-24"># Turno / Hora</th>
                  <th className="py-3.5 px-3 font-mono">Cód. Cliente</th>
                  <th className="py-3.5 px-4">Nombre del Cliente (SAP)</th>
                  <th className="py-3.5 px-3 text-center">Ronda / Seguimiento</th>
                  <th className="py-3.5 px-3 text-center">Urgencia / Mora</th>
                  <th className="py-3.5 px-4 text-right">Monto a Cobrar</th>
                  <th className="py-3.5 px-4">Contacto / Teléfono</th>
                  <th className="py-3.5 px-3">Gestor Comercial</th>
                  <th className="py-3.5 px-3 text-center">Estado</th>
                  <th className="py-3.5 px-4 text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-medium">
                {filteredDailySlots.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="py-12 text-center text-slate-500">
              {!monthlyStateLoaded
                ? 'La agenda se está cargando. Las gestiones aparecerán cuando esté lista.'
                : !activeDayPlan
                        ? `El día ${selectedDayOfMonth} no es hábil; no hay agenda planificada.`
                        : 'No se encontraron llamadas para este día con los filtros seleccionados.'}
                    </td>
                  </tr>
                ) : (
                  filteredDailySlots.map((slot, idx) => {
                    const client = slot.client;
                    const dailyGestion = findSlotGestion(slot);
                    const isResolved = Boolean(dailyGestion);
                    const displayedState = dailyGestion ? 'Gestionado' : 'Pendiente';
                    const isCritical = client.daysArrears >= 90;

                    return (
                      <tr
                        key={`${client.code}-day${selectedDayOfMonth}-${idx}`}
                        className={`hover:bg-slate-800/40 transition-colors group ${
                          isResolved ? 'bg-emerald-950/10' : isCritical ? 'bg-red-950/15' : ''
                        }`}
                      >
                        {/* Turno y Hora */}
                        <td className="py-3.5 px-3 text-center font-mono font-bold whitespace-nowrap">
                          <span className="text-white block">#{slot.turnNumber}</span>
                          <span className="text-[10px] text-blue-400 font-normal">{slot.timeSlot}</span>
                        </td>

                        {/* Cód. Cliente */}
                        <td className="py-3.5 px-3 font-mono font-bold text-blue-400 whitespace-nowrap">
                          <span className="px-2 py-1 rounded bg-blue-950/70 border border-blue-800/60">
                            {client.code}
                          </span>
                        </td>

                        {/* Nombre del Cliente */}
                        <td className="py-3.5 px-4">
                          <div className="flex flex-col max-w-xs sm:max-w-md">
                            <span className="font-semibold text-slate-100 group-hover:text-blue-300 transition-colors line-clamp-1">
                              {client.name}
                            </span>
                            <span className="text-[11px] text-slate-400 font-mono truncate">
                              {client.department} · {client.municipality}
                            </span>
                          </div>
                        </td>

                        {/* Ronda de Llamada (e.g. 1ª Llamada, 2ª Llamada) */}
                        <td className="py-3.5 px-3 text-center whitespace-nowrap">
                          <span
                            className={`inline-block px-2.5 py-0.5 rounded-full text-[11px] font-bold font-mono border ${
                              slot.callRound === 3
                                ? 'bg-red-950/90 text-red-200 border-red-700/70'
                                : slot.callRound === 2
                                ? 'bg-amber-950/90 text-amber-200 border-amber-700/70'
                                : 'bg-blue-950/90 text-blue-200 border-blue-700/70'
                            }`}
                          >
                            {slot.callRoundLabel || `${slot.callRound}ª Llamada`}
                          </span>
                        </td>

                        {/* Urgencia / Días de Mora */}
                        <td className="py-3.5 px-3 text-center whitespace-nowrap">
                          <span
                            className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-bold font-mono border ${
                              client.daysArrears > 120
                                ? 'bg-red-950/80 text-red-300 border-red-700/60 shadow-sm shadow-red-900/40'
                                : client.daysArrears > 60
                                ? 'bg-amber-950/80 text-amber-300 border-amber-700/60 shadow-sm shadow-amber-900/40'
                                : client.daysArrears > 30
                                ? 'bg-orange-950/80 text-orange-300 border-orange-700/60 shadow-sm shadow-orange-900/40'
                                : 'bg-blue-950/80 text-blue-300 border-blue-700/60 shadow-sm shadow-blue-900/40'
                            }`}
                          >
                            {client.debtVerified === false ? 'Pendiente SAN' : `${client.daysArrears} días`}
                          </span>
                        </td>

                        {/* Monto */}
                        <td className="py-3.5 px-4 text-right font-mono font-bold text-slate-100 tabular-nums whitespace-nowrap">
                          {client.debtVerified === false
                            ? 'Pendiente SAN'
                            : `${currentCountry === 'GT' ? 'Q' : '$'}${client.totalDebt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                        </td>

                        {/* Contacto / Teléfono */}
                        <td className="py-3.5 px-4 text-slate-300 font-mono whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span>{client.phone1 || client.celular || 'Sin teléfono'}</span>
                            {(client.phone1 || client.celular) && (
                              <a
                                href={`tel:${client.phone1 || client.celular}`}
                                className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-blue-400 transition-colors"
                                title="Llamar"
                              >
                                <PhoneCall className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                        </td>

                        {/* Gestor Comercial */}
                        <td className="py-3.5 px-3 text-slate-300 whitespace-nowrap">
                          <span className="text-[11px] px-2 py-0.5 rounded bg-slate-900 text-slate-300 border border-slate-800">
                            {client.salesManager || 'Gestor RED'}
                          </span>
                        </td>

                        {/* Estado */}
                        <td className="py-3.5 px-3 text-center whitespace-nowrap">
                          <span
                            className={`inline-block px-2.5 py-0.5 rounded-md text-[11px] font-semibold ${
                              isResolved
                                ? 'bg-emerald-950/80 text-emerald-300 border border-emerald-800/60'
                                : 'bg-blue-950/70 text-blue-300 border border-blue-800/60'
                            }`}
                          >
                            {displayedState}
                          </span>
                        </td>

                        {/* Acción */}
                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-2">
                          {renderEscalateButton(client)}
                          {dailyGestion ? (
                            <button
                              type="button"
                              onClick={() => setViewingGestion(dailyGestion)}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-600 transition-colors cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              Ver gestión
                            </button>
                          ) : readOnly ? (
                            <button
                              type="button"
                              disabled
                              className="px-3.5 py-1.5 rounded-lg text-xs font-bold text-slate-500 bg-slate-800 border border-slate-700 cursor-not-allowed"
                            >
                              Pendiente
                            </button>
                          ) : (
                            <button
                              onClick={() => openGestionForClient(client)}
                              className="px-3.5 py-1.5 rounded-lg text-xs font-bold text-white bg-blue-600 hover:bg-blue-500 shadow-md shadow-blue-600/30 transition-all cursor-pointer active:scale-95"
                            >
                              Gestionar Cliente
                            </button>
                          )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ========================================================================= */}
      {/* VISTA 2: MI CARTERA COMPLETA (TABLA GENERAL DE TODOS LOS CLIENTES) */}
      {/* ========================================================================= */}
      {activeTab === 'mi-cartera' && (
        <section id="mi-cartera" className="glass-panel rounded-2xl p-6 sm:p-8 space-y-6 animate-fade-in">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-md text-xs font-bold font-mono bg-blue-900/60 text-blue-300 border border-blue-700/50">
                  {currentCountry === 'SV' ? '🇸🇻 El Salvador' : '🇬🇹 Guatemala'}
                </span>
                <h2 className="text-2xl font-bold tracking-tight text-white">Mi Cartera Completa (General)</h2>
              </div>
              <p className="text-xs text-slate-400 mt-1.5 max-w-3xl">
                Clientes con deuda vencida verificada para el ciclo actual. Los clientes al día o con solo factura del mes vigente aparecerán en el siguiente ciclo.
              </p>
            </div>

            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2 text-xs font-mono text-slate-400 bg-slate-900/80 px-3 py-1.5 rounded-lg border border-slate-800">
                <span>Mostrando:</span>
                <span className="text-white font-bold">{filteredClients.length}</span>
                <span>de {monthlyStateLoaded ? portfolioClients.length : '—'} elegibles</span>
              </div>

              {/* Export menu */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setIsExportMenuOpen(!isExportMenuOpen)}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 border border-slate-700 transition-colors cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-blue-400" />
                  <span>Exportar Excel</span>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                </button>

                {isExportMenuOpen && (
                  <div className="absolute right-0 mt-2 w-48 rounded-xl bg-slate-900 border border-slate-800 shadow-xl z-20 py-1 text-xs">
                    <button
                      type="button"
                      onClick={() => handleExportXLSX('diario')}
                      className="w-full text-left px-3 py-2 text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      Exportar Cartera Actual
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportXLSX('acuerdos')}
                      className="w-full text-left px-3 py-2 text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      Exportar Acuerdos Resueltos
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportXLSX('no_contactados')}
                      className="w-full text-left px-3 py-2 text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      Exportar No Contactados
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Filter controls row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {/* Search box */}
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Buscar cliente, código o teléfono..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl glass-input placeholder:text-slate-500 font-medium"
              />
            </div>

            {/* Rango de Mora filter */}
            <div className="relative">
              <select
                value={selectedRangeFilter}
                onChange={(e) => onSelectRange(e.target.value as any)}
                className="w-full px-3 py-2 text-xs rounded-xl glass-input appearance-none cursor-pointer font-medium"
              >
                <option value="TODOS" className="bg-slate-900">Filtrar por: Rango de Mora (Todos)</option>
                <option value="0-30" className="bg-slate-900">0-30 días (No moroso)</option>
                <option value="31-60" className="bg-slate-900">31-60 días (Primer contacto)</option>
                <option value="61-90" className="bg-slate-900">61-90 días (Segundo contacto)</option>
                <option value="91-120" className="bg-slate-900">91-120 días (Tercer contacto)</option>
                <option value="120+" className="bg-slate-900">120+ días (Crítico)</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>

            {/* Estado de Gestión filter */}
            <div className="relative">
              <select
                value={stateFilter}
                onChange={(e) => setStateFilter(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-xl glass-input appearance-none cursor-pointer font-medium"
              >
                <option value="TODOS" className="bg-slate-900">Estado de cartera (Todos)</option>
                <option value="Pendiente" className="bg-slate-900">Pendiente de pago</option>
                <option value="No Contactado" className="bg-slate-900">No Contactado</option>
                <option value="Contactado" className="bg-slate-900">Contactado</option>
                <option value="Reprogramado" className="bg-slate-900">Reprogramado</option>
                <option value="Resuelto" className="bg-slate-900">Resuelto</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>

            {/* Prioridad filter */}
            <div className="relative">
              <select
                value={priorityFilter}
                onChange={(e) => setPriorityFilter(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-xl glass-input appearance-none cursor-pointer font-medium"
              >
                <option value="TODOS" className="bg-slate-900">Prioridad (Todas)</option>
                <option value="Alta" className="bg-slate-900">Prioridad Alta</option>
                <option value="Media" className="bg-slate-900">Prioridad Media</option>
                <option value="Normal" className="bg-slate-900">Prioridad Normal</option>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          {/* Full Cartera Table */}
          <div className="overflow-x-auto overflow-y-auto max-h-[640px] rounded-xl border border-slate-800 shadow-inner">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-slate-900 text-slate-300 uppercase tracking-wider font-semibold border-b border-slate-800 shadow-sm">
                <tr>
                  <th className="py-3.5 px-4 font-mono">Cód. Cliente</th>
                  <th className="py-3.5 px-4">Nombre del Cliente (SAP)</th>
                  <th className="py-3.5 px-4 text-center">Días de Mora</th>
                  <th className="py-3.5 px-4 text-right">Monto Total</th>
                  <th className="py-3.5 px-4">Contacto / Teléfono</th>
                  <th className="py-3.5 px-4">Gestor Comercial</th>
                  <th className="py-3.5 px-4">Estado de cartera</th>
                  <th className="py-3.5 px-4 text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-medium">
                {filteredClients.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-slate-500">
                      {!monthlyStateLoaded && selectedMonthKey >= currentMonthKey
                        ? 'Verificando deuda vencida en SAN…'
                        : monthlyStateError && selectedMonthKey >= currentMonthKey
                          ? 'No se pudo confirmar la mora en SAN. La cartera queda oculta hasta verificar los saldos.'
                          : 'No hay clientes con deuda vencida verificada para este ciclo o no coinciden con los filtros.'}
                    </td>
                  </tr>
                ) : (
                  filteredClients.map((client) => {
                    const latestManagement = latestManagementByClient.get(
                      `${client.country}:${client.code.trim().toUpperCase()}`,
                    );
                    const scheduledDate = getClientGestionDate(client);
                    const scheduledDayManagement = getManagementForClientDate(client, scheduledDate);
                    const managementToday = selectedMonthKey === currentMonthKey
                      ? getManagementForClientDate(client, todayKey)
                      : undefined;
                    const gestionToView = scheduledDayManagement || managementToday || latestManagement;
                    const blockReason = generalManagementBlockReasonByCode.get(client.code.trim().toUpperCase());
                    const addManagementDisabled = !monthlyStateLoaded
                      || !generalPortfolioManagementBlocksVerified
                      || selectedMonthKey !== currentMonthKey
                      || Boolean(blockReason);
                    const addManagementTitle = !monthlyStateLoaded
                      ? 'Espera a que se verifique la bitácora.'
                      : !generalPortfolioManagementBlocksVerified
                        ? 'No se pudieron verificar las promesas y reprogramaciones.'
                      : selectedMonthKey !== currentMonthKey
                        ? 'Las gestiones nuevas se registran en el mes actual.'
                      : blockReason === 'promise_pending'
                        ? 'Tiene una promesa de pago vigente.'
                        : blockReason === 'rescheduled_future'
                          ? 'Tiene una reprogramación para una fecha futura.'
                          : blockReason === 'escalated'
                            ? 'Escalado al administrador.'
                            : blockReason === 'client_closed'
                              ? 'Cliente de baja, fallecido o en proceso de baja.'
                              : blockReason === 'client_current'
                                ? 'Marcado como cliente al día este mes.'
                                : 'Agregar una gestión nueva desde la cartera general.';
                    return (
                      <React.Fragment key={client.code}>
                      <tr className="hover:bg-slate-800/40 transition-colors group">
                        {/* Cód. Cliente */}
                        <td className="py-3.5 px-4 font-mono font-bold text-blue-400 whitespace-nowrap">
                          <span className="px-2 py-1 rounded bg-blue-950/70 border border-blue-800/60">
                            {client.code}
                          </span>
                        </td>

                        {/* Nombre del Cliente */}
                        <td className="py-3.5 px-4">
                          <div className="flex flex-col max-w-xs sm:max-w-md">
                            <span className="font-semibold text-slate-100 group-hover:text-blue-300 transition-colors line-clamp-1">
                              {client.name}
                            </span>
                            <span className="text-[11px] text-slate-400 font-mono truncate">
                              {client.department} · {client.municipality}
                            </span>
                          </div>
                        </td>

                        {/* Días de Mora */}
                        <td className="py-3.5 px-4 text-center whitespace-nowrap">
                          <span
                            className={`inline-block px-3 py-1 rounded-full text-xs font-bold font-mono border ${
                              client.daysArrears > 120
                                ? 'bg-red-950/80 text-red-300 border-red-700/60 shadow-sm shadow-red-900/40'
                                : client.daysArrears > 60
                                ? 'bg-amber-950/80 text-amber-300 border-amber-700/60 shadow-sm shadow-amber-900/40'
                                : client.daysArrears > 30
                                ? 'bg-orange-950/80 text-orange-300 border-orange-700/60 shadow-sm shadow-orange-900/40'
                                : 'bg-blue-950/80 text-blue-300 border-blue-700/60 shadow-sm shadow-blue-900/40'
                            }`}
                          >
                            {client.debtVerified === false ? 'Pendiente SAN' : `${client.daysArrears} días`}
                          </span>
                        </td>

                        {/* Monto */}
                        <td className="py-3.5 px-4 text-right font-mono font-bold text-slate-100 tabular-nums whitespace-nowrap">
                          {client.debtVerified === false
                            ? 'Pendiente SAN'
                            : `$${client.totalDebt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                        </td>

                        {/* Contacto / Teléfono */}
                        <td className="py-3.5 px-4 text-slate-300 font-mono whitespace-nowrap">
                          <div className="flex flex-col">
                            <span>{client.phone1 || client.celular || 'Sin teléfono'}</span>
                            {client.phone2 && (
                              <span className="text-[10px] text-slate-500">{client.phone2}</span>
                            )}
                          </div>
                        </td>

                        {/* Gestor Comercial */}
                        <td className="py-3.5 px-4 text-slate-300 whitespace-nowrap">
                          <span className="text-[11px] px-2 py-0.5 rounded bg-slate-900 text-slate-300 border border-slate-800">
                            {client.salesManager || 'Gestor RED'}
                          </span>
                        </td>

                        {/* Estado de cartera y última gestión */}
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <div className="flex flex-col items-start gap-1">
                            <span
                              className={`inline-block px-2.5 py-0.5 rounded-md text-[11px] font-semibold ${
                                client.state === 'Resuelto'
                                  ? 'bg-emerald-950/80 text-emerald-300 border border-emerald-800/60'
                                  : client.state === 'No Contactado'
                                  ? 'bg-slate-800 text-slate-300 border border-slate-700'
                                  : 'bg-blue-950/70 text-blue-300 border border-blue-800/60'
                              }`}
                            >
                              {client.state === 'Pendiente' ? 'Pendiente de pago' : client.state}
                            </span>
                            {gestionToView && (
                              <span
                                className="text-[10px] font-medium text-emerald-300"
                                title={`${gestionToView.channel} · ${gestionToView.time}`}
                              >
                                Gestión: {gestionToView.date}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Acción */}
                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              aria-expanded={expandedHistoryClientCode === client.code}
                              onClick={() => setExpandedHistoryClientCode((current) => current === client.code ? '' : client.code)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-blue-200 bg-blue-950/60 border border-blue-800/60 hover:bg-blue-900/70 transition-colors"
                            >
                              <History className="w-3.5 h-3.5" />
                              Historial
                            </button>
                            {gestionToView && (
                              <button
                                type="button"
                                onClick={() => setViewingGestion(gestionToView)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-emerald-200 bg-emerald-950/70 border border-emerald-800/60 hover:bg-emerald-900/70 transition-colors cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" />
                                Ver gestión
                              </button>
                            )}
                            {renderEscalateButton(client)}
                            {!readOnly && (
                              <button
                                type="button"
                                disabled={addManagementDisabled}
                                title={addManagementTitle}
                                onClick={() => openGestionForClient(client, true)}
                                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-white transition-all ${
                                  addManagementDisabled
                                    ? 'bg-slate-700 text-slate-400 cursor-not-allowed opacity-70'
                                    : 'bg-blue-600 hover:bg-blue-500 shadow-md shadow-blue-600/30 cursor-pointer active:scale-95'
                                }`}
                              >
                                <Plus className="w-3.5 h-3.5" />
                                Agregar gestión
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {expandedHistoryClientCode === client.code && (
                        <tr>
                          <td colSpan={8} className="p-3">
                            <ClientManagementHistory client={client} onViewRecord={setViewingGestion} />
                          </td>
                        </tr>
                      )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {viewingGestion && (
        <GestionReadOnlyModal
          record={viewingGestion}
          client={clients.find((client) => client.code === viewingGestion.clientCode && client.country === viewingGestion.country)}
          dynamicFields={dynamicFields}
          onClose={() => setViewingGestion(null)}
          onEdit={!readOnly
            && !viewingGestion.isSharedManagement
            && viewingGestion.agentId === agent.id
            && onEditSavedGestion
            ? () => {
                const client = clients.find((item) =>
                  item.code === viewingGestion.clientCode && item.country === viewingGestion.country
                );
                if (client) onEditSavedGestion(viewingGestion, client);
                setViewingGestion(null);
              }
            : undefined}
          onNewManagement={!readOnly
            ? () => {
                const client = clients.find((item) =>
                  item.code === viewingGestion.clientCode && item.country === viewingGestion.country
                );
                if (client) onOpenGestionModal(client);
                setViewingGestion(null);
              }
            : undefined}
        />
      )}
    </div>
  );
};
