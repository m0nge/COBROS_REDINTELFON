import type { Client, GestionAuditRecord } from '../types';
import {
  BUSINESS_HOURS_SLOTS,
  calculateMoraRange,
  type ScheduledCallSlot,
} from './moraLogic';
import {
  getManagementScheduledDateKey,
  getRecordDateKey,
  isComplianceEligibleManagement,
  isPersistedManagement,
} from './gestionDates';
import { telegestionOutcome } from '../../shared/telegestion';
import type { DailyReportRow } from '../../shared/dailyManagementReport';

export interface DailyAgendaDisplaySlot extends ScheduledCallSlot {
  management?: GestionAuditRecord;
  outsideAgenda?: boolean;
}

export interface AssignedAgendaLookup {
  assignedCodesByDate: Map<string, Set<string>>;
  regularAssignedDatesByCode: Map<string, string[]>;
  verifiedAssignedDates?: Set<string>;
}

const FOLLOW_UP_SLOT_PATTERN = /reprogramaci[oó]n|promesa vencida/i;

export function buildAssignedAgendaLookup(
  slotsByDate: Iterable<readonly [string, Iterable<{ client: { code: string }; callRoundLabel?: string }>]>,
  verifiedAssignedDates?: Iterable<string>,
): AssignedAgendaLookup {
  const assignedCodesByDate = new Map<string, Set<string>>();
  const regularDateSetsByCode = new Map<string, Set<string>>();

  for (const [dateKey, slots] of slotsByDate) {
    if (!dateKey) continue;
    const codes = assignedCodesByDate.get(dateKey) || new Set<string>();
    for (const slot of slots) {
      const code = String(slot.client.code || '').trim().toUpperCase();
      if (!code) continue;
      codes.add(code);
      if (!FOLLOW_UP_SLOT_PATTERN.test(String(slot.callRoundLabel || ''))) {
        const dates = regularDateSetsByCode.get(code) || new Set<string>();
        dates.add(dateKey);
        regularDateSetsByCode.set(code, dates);
      }
    }
    assignedCodesByDate.set(dateKey, codes);
  }

  const regularAssignedDatesByCode = new Map<string, string[]>();
  regularDateSetsByCode.forEach((dates, code) => {
    regularAssignedDatesByCode.set(code, [...dates].sort());
  });
  return {
    assignedCodesByDate,
    regularAssignedDatesByCode,
    verifiedAssignedDates: verifiedAssignedDates ? new Set(verifiedAssignedDates) : undefined,
  };
}

/**
 * Resolves which agenda date owns a persisted management record:
 * 1. If the client is assigned on the day the management was actually recorded
 *    (created_at in El Salvador), attach it to that day so completed assigned
 *    calls never remain "Pendiente" because of a stale scheduledForDate.
 * 2. If the record has an explicit scheduledForDate where the client is
 *    assigned, honor it for same-day/past dates, or for future regular planned
 *    slots when the record is not a reschedule (never let a prior day's
 *    reschedule satisfy a future "Reprogramación programada" slot).
 * 3. Only when the activity day's full assigned list is verified and does not
 *    contain the client (and the record is not a reschedule), route an advance
 *    management onto the client's next regular assigned day.
 * 4. Otherwise keep the record on its activity date (or scheduled date).
 */
export function resolveEffectiveManagementDateKey(
  record: Pick<
    GestionAuditRecord,
    'clientCode' | 'timestamp' | 'date' | 'scheduledForDate' | 'status' | 'dynamicValues'
  >,
  lookup: AssignedAgendaLookup,
): string | null {
  const code = String(record.clientCode || '').trim().toUpperCase();
  const scheduledDate = getManagementScheduledDateKey(record);
  const activityDate = getRecordDateKey(record);
  if (!code) return activityDate || scheduledDate;

  const isReschedule = record.status === 'Reprogramado'
    || Boolean(record.dynamicValues?.rescheduleDate);

  if (activityDate && lookup.assignedCodesByDate.get(activityDate)?.has(code)) {
    return activityDate;
  }

  if (scheduledDate && lookup.assignedCodesByDate.get(scheduledDate)?.has(code)) {
    const isFutureScheduled = Boolean(activityDate && scheduledDate > activityDate);
    if (!isFutureScheduled) return scheduledDate;
    if (!isReschedule && lookup.regularAssignedDatesByCode.get(code)?.includes(scheduledDate)) {
      return scheduledDate;
    }
  }

  if (
    !isReschedule
    && activityDate
    && (!lookup.verifiedAssignedDates || lookup.verifiedAssignedDates.has(activityDate))
  ) {
    const regularDates = lookup.regularAssignedDatesByCode.get(code) || [];
    const upcomingRegular = regularDates.find((dateKey) => dateKey > activityDate);
    if (upcomingRegular) return upcomingRegular;
  }

  return activityDate || scheduledDate;
}

export function getPersistedManagementsForDate(
  records: GestionAuditRecord[],
  dateKey: string,
  lookup?: AssignedAgendaLookup,
): GestionAuditRecord[] {
  return records.filter((record) => {
    if (!isPersistedManagement(record)) return false;
    const effectiveDate = lookup
      ? resolveEffectiveManagementDateKey(record, lookup)
      : getManagementScheduledDateKey(record);
    return effectiveDate === dateKey;
  });
}

export function getDailyAgendaDisplayCounts(slots: DailyAgendaDisplaySlot[]) {
  return slots.reduce(
    (counts, slot) => {
      if (slot.outsideAgenda) return counts;
      if (slot.management) counts.managedCount += 1;
      else counts.pendingCount += 1;
      return counts;
    },
    { managedCount: 0, pendingCount: 0 },
  );
}

export function isDailyManagementValid(record: GestionAuditRecord): boolean {
  const values = record.dynamicValues || {};
  const code = String(values.sanTipificationCode || '').trim();
  if (!code) return isComplianceEligibleManagement(record);

  const outcome = telegestionOutcome(code, values.gestionado ?? record.contactSuccess);
  if (outcome === 'payment') return isComplianceEligibleManagement(record);
  if (outcome !== 'promise' || record.aiVerdict === 'Inválida') return false;

  const contact = record.contactSuccess
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLocaleLowerCase();
  return contact === 'si'
    && Boolean(record.deadlineDate || values.deadlineDate || values.promiseDate)
    && Number(record.committedAmount ?? values.promiseAmount) > 0;
}

export function getDailyAgendaManagementBreakdown(slots: DailyAgendaDisplaySlot[]) {
  return slots.reduce(
    (counts, slot) => {
      if (slot.outsideAgenda) return counts;
      counts.assigned += 1;
      if (!slot.management) {
        counts.notManaged += 1;
      } else if (isDailyManagementValid(slot.management)) {
        counts.valid += 1;
      } else {
        counts.notValid += 1;
      }
      return counts;
    },
    { assigned: 0, valid: 0, notValid: 0, notManaged: 0 },
  );
}

export function getManagementCompliancePercent(breakdown: {
  assigned: number;
  valid: number;
  notValid: number;
}): number | null {
  if (breakdown.assigned <= 0) return null;
  return Number((((breakdown.valid + breakdown.notValid) / breakdown.assigned) * 100).toFixed(1));
}

function recordTime(record: GestionAuditRecord): number {
  const timestamp = Date.parse(record.timestamp || '');
  if (Number.isFinite(timestamp)) return timestamp;
  const time = Date.parse(`${record.scheduledForDate || record.date} ${record.time || ''}`);
  return Number.isFinite(time) ? time : 0;
}

function getCallRound(record: GestionAuditRecord, fallback: number): number {
  const match = String(record.callRoundLabel || '').match(/(\d+)\s*[ªº]/);
  return match ? Number(match[1]) : fallback;
}

function clientFromRecord(record: GestionAuditRecord, source?: Client): Client {
  const callRound = getCallRound(record, source?.callRound || 1);
  const callRoundLabel = record.callRoundLabel || 'Gestión registrada';
  if (source) {
    return {
      ...source,
      scheduledDate: record.scheduledForDate || source.scheduledDate,
      scheduledDay: record.scheduledForDate
        ? Number(record.scheduledForDate.slice(8, 10))
        : source.scheduledDay,
      callRound,
      callRoundLabel,
    };
  }

  return {
    code: record.clientCode,
    name: record.clientName || record.clientCode,
    country: record.country,
    totalDebt: Number(record.totalDebt) || 0,
    debtVerified: false,
    daysArrears: 0,
    moraRange: '0-30',
    state: 'Resuelto',
    priority: 'Normal',
    invoiceDate: '',
    dueDate: '',
    scheduledDate: record.scheduledForDate,
    scheduledDay: record.scheduledForDate
      ? Number(record.scheduledForDate.slice(8, 10))
      : undefined,
    callRound,
    callRoundLabel,
  };
}

/**
 * Keeps already-managed clients visible alongside the remaining work for a day.
 * A client is shown once; if multiple valid records exist, its latest one opens
 * as the detail for that row.
 */
export function buildDailyAgendaDisplaySlots(
  pendingSlots: ScheduledCallSlot[],
  managedRecords: GestionAuditRecord[],
  clients: Client[],
  selectedDay: number,
): DailyAgendaDisplaySlot[] {
  const clientsByCode = new Map(
    clients.map((client) => [`${client.country}:${client.code.toUpperCase()}`, client]),
  );
  const managedByCode = new Map<string, GestionAuditRecord>();

  managedRecords
    .slice()
    .sort((left, right) => recordTime(left) - recordTime(right))
    .forEach((record) => {
      const key = `${record.country}:${record.clientCode.toUpperCase()}`;
      const existing = managedByCode.get(key);
      if (!existing || recordTime(record) >= recordTime(existing)) {
        managedByCode.set(key, record);
      }
    });

  const assignedSlots: DailyAgendaDisplaySlot[] = [];
  const assignedCodes = new Set<string>();
  for (const slot of pendingSlots) {
    const key = `${slot.client.country}:${slot.client.code.trim().toUpperCase()}`;
    if (assignedCodes.has(key)) continue;
    assignedCodes.add(key);
    const management = managedByCode.get(key);
    if (management) managedByCode.delete(key);
    assignedSlots.push({ ...slot, management, outsideAgenda: false });
  }

  // A management that was made outside the generated plan is still visible,
  // but it must not reorder the originally assigned daily slots.
  const nextTurnNumber = assignedSlots.reduce(
    (largest, slot) => Math.max(largest, slot.turnNumber || 0),
    0,
  );
  const extraManagedSlots: DailyAgendaDisplaySlot[] = [...managedByCode.values()]
    .sort((left, right) => recordTime(left) - recordTime(right))
    .map((record, index) => {
      const source = clientsByCode.get(`${record.country}:${record.clientCode.trim().toUpperCase()}`);
      const client = clientFromRecord(record, source);
      return {
        client,
        scheduledDay: selectedDay,
        callRound: client.callRound || 1,
        callRoundLabel: record.callRoundLabel || client.callRoundLabel || 'Gestión registrada',
        turnNumber: nextTurnNumber + index + 1,
        timeSlot: record.time || '',
        management: record,
        outsideAgenda: true,
      };
    });

  return [...assignedSlots, ...extraManagedSlots];
}

function isInactiveAgendaSlot(
  callRoundLabel?: string | null,
  client?: Partial<Client> | null,
): boolean {
  if (client?.isInactive === true) return true;
  if (String(client?.status || client?.estatus || '').toUpperCase().includes('INACT')) return true;
  return String(callRoundLabel || '').toLowerCase().includes('inactiva');
}

export function restoreDailyAgendaSlotsFromSnapshot(
  rows: DailyReportRow[],
  plannedSlots: ScheduledCallSlot[],
  clients: Client[],
  selectedDay: number,
  country: Client['country'],
  options: {
    target?: number;
    completeToTarget?: boolean;
  } = {},
): ScheduledCallSlot[] {
  const normalizeCode = (value: string) => value.trim().toUpperCase();
  const plannedByCode = new Map(
    plannedSlots.map((slot) => [normalizeCode(slot.client.code), slot]),
  );
  const clientsByCode = new Map(
    clients
      .filter((client) => client.country === country)
      .map((client) => [normalizeCode(client.code), client]),
  );
  const seenCodes = new Set<string>();
  const restored: ScheduledCallSlot[] = [];
  const deferredInactiveRows: DailyReportRow[] = [];
  const orderedRows = rows.slice().sort((left, right) => left.turnNumber - right.turnNumber);

  const pushSnapshotRow = (row: DailyReportRow) => {
    if (options.target !== undefined && restored.length >= options.target) return;
    const code = normalizeCode(row.clientCode);
    if (!code || seenCodes.has(code)) return;
    if (row.outsideAgenda === true) return;
    const planned = plannedByCode.get(code);
    const liveClient = clientsByCode.get(code);
    const effectiveDaysArrears = Number(
      planned?.client.daysArrears ?? liveClient?.daysArrears ?? row.daysArrears ?? 0,
    );
    if (!(effectiveDaysArrears > 0)) return;

    const daysArrears = row.daysArrears ?? 0;
    const balance = row.balance === null || row.balance === undefined
      ? null
      : Number(row.balance);
    const baseClient = planned?.client || clientsByCode.get(code) || {
      code,
      name: row.clientName || code,
      country,
      totalDebt: balance !== null && Number.isFinite(balance) ? balance : 0,
      debtVerified: balance !== null && Number.isFinite(balance),
      daysArrears,
      moraRange: calculateMoraRange(daysArrears),
      state: 'Pendiente' as const,
      priority: daysArrears >= 90 ? 'Alta' as const : daysArrears > 30 ? 'Media' as const : 'Normal' as const,
      invoiceDate: '',
      dueDate: '',
    };
    const turnNumber = restored.length + 1;
    const callRound = planned?.callRound || 1;
    const callRoundLabel = planned?.callRoundLabel
      || row.callRoundLabel
      || 'Asignación conservada';
    const inactive = isInactiveAgendaSlot(callRoundLabel, baseClient);
    const client: Client = inactive
      ? {
        ...baseClient,
        isInactive: true,
        status: 'Inactivo',
        estatus: 'Inactivo',
        scheduledDay: selectedDay,
        callRound,
        callRoundLabel,
      }
      : {
        ...baseClient,
        scheduledDay: selectedDay,
        callRound,
        callRoundLabel,
      };
    restored.push({
      ...(planned || {}),
      client,
      scheduledDay: selectedDay,
      callRound,
      callRoundLabel,
      turnNumber,
      timeSlot: planned?.timeSlot || BUSINESS_HOURS_SLOTS[(turnNumber - 1) % BUSINESS_HOURS_SLOTS.length],
    });
    seenCodes.add(code);
  };

  for (const row of orderedRows) {
    if (options.target !== undefined && restored.length >= options.target) break;
    const code = normalizeCode(row.clientCode);
    const planned = plannedByCode.get(code);
    const label = planned?.callRoundLabel || row.callRoundLabel;
    if (
      options.completeToTarget
      && row.classification === 'unmanaged'
      && isInactiveAgendaSlot(label, planned?.client)
    ) {
      deferredInactiveRows.push(row);
      continue;
    }
    pushSnapshotRow(row);
  }

  const pushPlannedSlot = (slot: ScheduledCallSlot) => {
    if (options.target !== undefined && restored.length >= options.target) return;
    const code = normalizeCode(slot.client.code);
    if (
      !code
      || seenCodes.has(code)
      || Number(slot.client.daysArrears) <= 0
    ) return;
    const turnNumber = restored.length + 1;
    const inactive = isInactiveAgendaSlot(slot.callRoundLabel, slot.client);
    restored.push({
      ...slot,
      client: inactive
        ? { ...slot.client, isInactive: true, status: 'Inactivo', estatus: 'Inactivo', scheduledDay: selectedDay }
        : { ...slot.client, scheduledDay: selectedDay },
      scheduledDay: selectedDay,
      turnNumber,
      timeSlot: slot.timeSlot || BUSINESS_HOURS_SLOTS[(turnNumber - 1) % BUSINESS_HOURS_SLOTS.length],
    });
    seenCodes.add(code);
  };

  if (options.completeToTarget && options.target !== undefined) {
    // Active planned slots always take priority over unmanaged inactive fillers.
    for (const slot of plannedSlots) {
      if (isInactiveAgendaSlot(slot.callRoundLabel, slot.client)) continue;
      pushPlannedSlot(slot);
    }
    // Among unmanaged inactive fillers (saved snapshot rows + freshly fetched fillers),
    // always pick the lowest daysArrears first (e.g. 30 days before 365 days).
    type InactiveCandidate =
      | { kind: 'planned'; slot: ScheduledCallSlot; daysArrears: number; debt: number; code: string }
      | { kind: 'row'; row: DailyReportRow; daysArrears: number; debt: number; code: string };
    const inactiveCandidates: InactiveCandidate[] = [];
    for (const slot of plannedSlots) {
      if (!isInactiveAgendaSlot(slot.callRoundLabel, slot.client)) continue;
      const daysArrears = Number(slot.client.daysArrears) || 0;
      if (!(daysArrears > 0)) continue;
      inactiveCandidates.push({
        kind: 'planned',
        slot,
        daysArrears,
        debt: Number(slot.client.totalDebt) || 0,
        code: normalizeCode(slot.client.code),
      });
    }
    for (const row of deferredInactiveRows) {
      const code = normalizeCode(row.clientCode);
      const planned = plannedByCode.get(code);
      const liveClient = clientsByCode.get(code);
      const daysArrears = Number(
        planned?.client.daysArrears ?? liveClient?.daysArrears ?? row.daysArrears ?? 0,
      );
      if (!(daysArrears > 0)) continue;
      inactiveCandidates.push({
        kind: 'row',
        row,
        daysArrears,
        debt: Number(planned?.client.totalDebt ?? liveClient?.totalDebt ?? row.balance ?? 0),
        code,
      });
    }
    inactiveCandidates.sort((left, right) =>
      left.daysArrears - right.daysArrears
      || right.debt - left.debt
      || (left.kind === 'planned' ? 0 : 1) - (right.kind === 'planned' ? 0 : 1)
      || left.code.localeCompare(right.code)
    );
    for (const candidate of inactiveCandidates) {
      if (restored.length >= options.target) break;
      if (candidate.kind === 'planned') pushPlannedSlot(candidate.slot);
      else pushSnapshotRow(candidate.row);
    }
  }

  return restored;
}
