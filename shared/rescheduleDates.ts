const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value: string): boolean {
  const match = value.match(ISO_DATE_PATTERN);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

/**
 * Returns the next weekday (Mon-Fri) strictly after `baseDateKey`.
 * Friday rolls over to Monday; Saturday and Sunday roll over to Monday.
 */
export function getNextBusinessDayKey(baseDateKey: string): string {
  const normalized = String(baseDateKey || '').trim().slice(0, 10);
  if (!isValidIsoDate(normalized)) return '';
  const [year, month, day] = normalized.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day, 12));
  next.setUTCDate(next.getUTCDate() + 1);
  while (next.getUTCDay() === 0 || next.getUTCDay() === 6) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.toISOString().slice(0, 10);
}

/**
 * Neutralizes any historical far-out reschedule date by clamping it to the
 * next business day after the date the management was recorded.
 */
export function clampRescheduleDateToNextBusinessDay(
  rescheduleDate: string,
  recordDateKey: string,
): string {
  const normalizedTarget = String(rescheduleDate || '').trim().slice(0, 10);
  if (!isValidIsoDate(normalizedTarget)) return '';
  const normalizedRecord = String(recordDateKey || '').trim().slice(0, 10);
  if (!isValidIsoDate(normalizedRecord)) return normalizedTarget;
  const nextBusinessDay = getNextBusinessDayKey(normalizedRecord);
  if (!nextBusinessDay) return normalizedTarget;
  return normalizedTarget > nextBusinessDay ? nextBusinessDay : normalizedTarget;
}
