export {
  clampRescheduleDateToNextBusinessDay,
  getNextBusinessDayKey,
} from '../shared/rescheduleDates.js';

export function getElSalvadorDateKey(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  return year && month && day ? `${year}-${month}-${day}` : '';
}

export function isValidNewPromiseDate(
  targetDate: string,
  today: string,
  unchangedExistingDate = '',
): boolean {
  if (!isDateKey(targetDate)) return false;
  if (targetDate === unchangedExistingDate) return true;
  return isDateKey(today) && targetDate >= today;
}

function isDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function isValidFutureRescheduleDate(targetDate: string, today: string): boolean {
  if (!isDateKey(targetDate) || !isDateKey(today) || targetDate < today) return false;
  const date = new Date(`${targetDate}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === targetDate;
}
