export type GeneralPortfolioManagementRecord = {
  timestamp?: string | null;
  agreement?: string | null;
  contactSuccess?: string | null;
  deadlineDate?: string | null;
  committedAmount?: number | null;
  aiVerdict?: string | null;
  validationPassed?: boolean | null;
  status?: string | null;
  dynamicValues?: Record<string, unknown> | null;
};

import {
  CURRENT_CLIENT_TIPIFICATION_CODES,
  PERMANENT_CLOSE_TIPIFICATION_CODES,
  telegestionOutcome,
} from '../../shared/telegestion.js';

export type GeneralPortfolioManagementBlockReason =
  | 'client_closed'
  | 'escalated'
  | 'client_current'
  | 'promise_pending'
  | 'rescheduled_future'
  | null;

/** Reasons that take the client out of every agent list, not only one day. */
export const REMOVED_FROM_AGENT_LISTS_REASONS = new Set<string>(['client_closed', 'escalated', 'client_current']);

/**
 * Tipifications that end the agent's work on a client: baja, fallecido and
 * proceso de baja for good; ilocalizable and sin voluntad de pago go to the
 * admin; cliente al día for the rest of the month.
 */
export function getTipificationRemovalReason(
  records: Iterable<GeneralPortfolioManagementRecord>,
  todayKey: string,
): 'client_closed' | 'escalated' | 'client_current' | null {
  const ordered = [...records].sort((left, right) => recordTime(left) - recordTime(right));
  const monthKey = todayKey.slice(0, 7);
  let currentThisMonth = false;
  for (const record of ordered) {
    if (record.aiVerdict === 'Inválida') continue;
    const values = record.dynamicValues || {};
    const code = String(values.sanTipificationCode || '').trim();
    if (telegestionOutcome(code, values.gestionado) !== 'close') continue;
    if (PERMANENT_CLOSE_TIPIFICATION_CODES.has(code)) return 'client_closed';
    const recordMonth = String(values.periodMonth || values.scheduledForDate || record.timestamp || '').slice(0, 7);
    if (CURRENT_CLIENT_TIPIFICATION_CODES.has(code) && recordMonth === monthKey) currentThisMonth = true;
  }
  const latestValues = ordered.at(-1)?.dynamicValues || {};
  if (telegestionOutcome(String(latestValues.sanTipificationCode || '').trim(), latestValues.gestionado) === 'escalate') {
    return 'escalated';
  }
  return currentThisMonth ? 'client_current' : null;
}

function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === value;
}

function isValidPromise(record: GeneralPortfolioManagementRecord): boolean {
  const agreement = String(record.agreement || '').trim().toLocaleLowerCase();
  const contact = String(record.contactSuccess || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLocaleLowerCase();
  const values = record.dynamicValues || {};
  return (
    (agreement === 'promesa de pago' || agreement === 'negociación de cuotas')
    && record.aiVerdict !== 'Inválida'
    && record.validationPassed !== false
    && contact === 'si'
    && isDateKey(record.deadlineDate)
    && Number(record.committedAmount) > 0
    && values.promiseVerificationStatus !== 'paid'
  );
}

function isVerifiedPayment(record: GeneralPortfolioManagementRecord): boolean {
  const values = record.dynamicValues || {};
  if (values.promiseVerificationStatus === 'paid') return true;
  return (
    record.status === 'Resuelto'
    && (
      String(record.agreement || '').trim().toLocaleLowerCase() === 'pago realizado'
      || values.paymentOutcome === 'payment_received'
    )
    && (
      values.summaryOnly === true
      || (Boolean(values.paymentDate) && Boolean(values.paymentEvidencePath))
    )
  );
}

function recordTime(record: GeneralPortfolioManagementRecord): number {
  const time = Date.parse(String(record.timestamp || ''));
  return Number.isFinite(time) ? time : 0;
}

export function getGeneralPortfolioManagementBlockReason(
  records: Iterable<GeneralPortfolioManagementRecord>,
  todayKey: string,
): GeneralPortfolioManagementBlockReason {
  const ordered = [...records].sort((left, right) => recordTime(left) - recordTime(right));
  const removalReason = getTipificationRemovalReason(ordered, todayKey);
  if (removalReason) return removalReason;
  let latestPaymentTime = -1;
  let latestPromise: GeneralPortfolioManagementRecord | undefined;

  for (const record of ordered) {
    if (isVerifiedPayment(record)) latestPaymentTime = recordTime(record);
    if (isValidPromise(record) && recordTime(record) > latestPaymentTime) latestPromise = record;
  }

  if (
    latestPromise
    && recordTime(latestPromise) > latestPaymentTime
    && isDateKey(latestPromise.deadlineDate)
    && latestPromise.deadlineDate >= todayKey
  ) {
    return 'promise_pending';
  }

  const latestManagement = ordered.at(-1);
  const values = latestManagement?.dynamicValues || {};
  const rescheduleDate = String(values.rescheduleDate || values.scheduledDate || '').slice(0, 10);
  if (
    latestManagement?.status === 'Reprogramado'
    && isDateKey(rescheduleDate)
    && rescheduleDate > todayKey
  ) {
    return 'rescheduled_future';
  }

  return null;
}
