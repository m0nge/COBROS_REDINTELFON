import type { Client, GestionAuditRecord } from '../types';
import type { ScheduledCallSlot } from './moraLogic';
import { isComplianceEligibleManagement } from './gestionDates';
import { telegestionOutcome } from '../../shared/telegestion';

export interface DailyAgendaDisplaySlot extends ScheduledCallSlot {
  management?: GestionAuditRecord;
}

export function getDailyAgendaDisplayCounts(slots: DailyAgendaDisplaySlot[]) {
  return slots.reduce(
    (counts, slot) => {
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
    assignedSlots.push({ ...slot, management });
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
      };
    });

  return [...assignedSlots, ...extraManagedSlots];
}
