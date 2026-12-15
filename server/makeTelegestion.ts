import { telegestionOutcome } from '../shared/telegestion.js';

export type MakeTelegestionInput = {
  clientCode: string;
  clientName: string;
  country: string;
  username: string;
  timestamp: string;
  tipificationCode: string;
  managed: string;
  comment: string;
  promiseDate?: string;
  promiseTime?: string;
  promiseAmount?: number | string;
  rescheduleDate?: string;
  paymentDate?: string;
  paymentAmount?: number | string;
  email1?: string | null;
  email2?: string | null;
  contactPhone?: string | null;
};

export type MakeTelegestionPayload = {
  codigo_cliente: string;
  nombre_cliente: string;
  pais: string;
  usuario: string;
  fecha_inicio: string;
  tipo_gestion: string;
  comentario: string;
  gestionado: 'S' | 'N';
  proxima_llamada: string | null;
  monto_promesa: string;
  fecha_promesa: string | null;
  monto_recuperado: string;
  correo1: string | null;
  correo2: string | null;
  numero_contacto: string | null;
};

export type MakeTelegestionResult = {
  status: 'saved' | 'failed' | 'skipped' | 'pending';
  httpStatus?: number;
  reason?: 'not_eligible' | 'missing_configuration' | 'invalid_payload' | 'request_failed';
};

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function amountText(value: unknown): string {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? String(amount) : '0';
}

function formatTime(value: unknown): string {
  const match = text(value).match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? `${match[1]}:${match[2]}` : '10:00';
}

function validDateKey(value: unknown): string | null {
  const match = text(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() + 1 !== Number(month)
    || date.getUTCDate() !== Number(day)
  ) return null;
  return `${year}-${month}-${day}`;
}

function addOneDay(dateKey: string): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

function formatDateTime(date: string, time?: string): string | null {
  const validDate = validDateKey(date);
  return validDate ? `${validDate} ${formatTime(time)}` : null;
}

function formatStartDateTime(value: string): string | null {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestamp));
  const part = (type: string) => parts.find((item) => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

export function buildMakeTelegestionPayload(input: MakeTelegestionInput): MakeTelegestionPayload | null {
  const code = text(input.tipificationCode);
  const startDateTime = formatStartDateTime(input.timestamp);
  const outcome = telegestionOutcome(code, input.managed);
  if (!outcome || !startDateTime) return null;

  const isPromise = outcome === 'promise';
  const isPaid = outcome === 'payment';
  const isReschedule = outcome === 'reschedule';
  const promiseDateTime = isPromise
    ? formatDateTime(text(input.promiseDate), text(input.promiseTime))
    : null;
  const rescheduleDateTime = isReschedule
    ? formatDateTime(text(input.rescheduleDate))
    : null;
  const paymentDateTime = isPaid
    ? formatDateTime(text(input.paymentDate))
    : null;
  const promiseAmount = isPromise ? amountText(input.promiseAmount) : '0';
  const recoveredAmount = isPromise
    ? promiseAmount
    : isPaid ? amountText(input.paymentAmount) : '0';

  if (
    (isPromise && (!promiseDateTime || Number(promiseAmount) <= 0))
    || (isReschedule && !rescheduleDateTime)
    || (isPaid && (!paymentDateTime || Number(recoveredAmount) <= 0))
  ) return null;

  const nextCallDateTime = isPromise
    ? formatDateTime(addOneDay(promiseDateTime!.slice(0, 10)), promiseDateTime!.slice(11))
    : isReschedule ? rescheduleDateTime : null;
  const recordDateTime = isPaid ? null : promiseDateTime || rescheduleDateTime || startDateTime;
  const managed = isReschedule
    ? text(input.managed).toUpperCase() === 'S' ? 'S' : 'N'
    : 'S';
  return {
    codigo_cliente: text(input.clientCode).toUpperCase(),
    nombre_cliente: text(input.clientName),
    pais: text(input.country).toUpperCase(),
    usuario: text(input.username).split('@')[0].toUpperCase(),
    fecha_inicio: startDateTime,
    tipo_gestion: code,
    comentario: text(input.comment),
    gestionado: managed,
    proxima_llamada: nextCallDateTime,
    monto_promesa: promiseAmount,
    fecha_promesa: recordDateTime,
    monto_recuperado: recoveredAmount,
    correo1: text(input.email1) || null,
    correo2: text(input.email2) || null,
    numero_contacto: text(input.contactPhone) || null,
  };
}

export async function sendMakeTelegestion(input: MakeTelegestionInput): Promise<MakeTelegestionResult> {
  const payload = buildMakeTelegestionPayload(input);
  if (!payload) return { status: 'failed', reason: 'invalid_payload' };

  const webhookUrl = text(process.env.MAKE_TELEGESTION_WEBHOOK_URL);
  if (!webhookUrl) return { status: 'failed', reason: 'missing_configuration' };

  let url: URL;
  try {
    url = new URL(webhookUrl);
    if (url.protocol !== 'https:') return { status: 'failed', reason: 'missing_configuration' };
  } catch {
    return { status: 'failed', reason: 'missing_configuration' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return response.ok
      ? { status: 'saved', httpStatus: response.status }
      : { status: 'failed', httpStatus: response.status, reason: 'request_failed' };
  } catch {
    return { status: 'failed', reason: 'request_failed' };
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendMakeTelegestionWithResponseBudget(
  input: MakeTelegestionInput,
  onBackgroundResult?: (result: MakeTelegestionResult) => Promise<void> | void,
): Promise<MakeTelegestionResult> {
  const delivery = sendMakeTelegestion(input);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    delivery,
    new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), 500);
    }),
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  if (result) return result;

  void delivery.then(async (backgroundResult) => {
    if (onBackgroundResult) {
      await onBackgroundResult(backgroundResult);
    } else if (backgroundResult.status === 'failed') {
      console.warn('[telegestion] Background Make delivery failed.');
    }
  }).catch(() => {
    console.warn('[telegestion] Background Make delivery follow-up failed.');
  });
  return { status: 'pending' };
}
