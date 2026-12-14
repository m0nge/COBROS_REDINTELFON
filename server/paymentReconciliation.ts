import { timingSafeEqual } from 'node:crypto';
import { getSapPortfolioAssignmentRows, supabaseRestRequest } from './supabaseAuth.js';
import { reconcilePbxTranscriptions } from './routes/pbxTranscriptionsCron.js';
import { closeOpenEscalationsForClient } from './escalationResolution.js';

type Country = 'SV' | 'GT';
type PromiseRecord = {
  id: string;
  cliente_id: string;
  acuerdo: string;
  monto_comprometido: number | string | null;
  created_at: string;
  fecha_limite_pago?: string | null;
  valores_dinamicos?: Record<string, unknown> | null;
  clientes?: { codigo?: string; pais?: Country } | null;
};
type ClientPeriod = {
  country: Country;
  clientCode: string;
  periods: Map<string, number>;
  latestPromise?: PromiseRecord;
};
export type SanMonthPaymentCheck = {
  status: 'paid' | 'unpaid' | 'unknown';
  amount: number;
};
export type SanPromisePaymentCheck = {
  status: 'paid' | 'unpaid' | 'unknown' | 'not_due';
  amount: number;
  availableOn?: string;
};

const MAX_ROWS = 1000;
const MAX_PAGES = 20;
const SAN_CONCURRENCY = 6;
const SAN_TIMEOUT_MS = 40000;
const SAN_ATTEMPTS = 3;
const PORTFOLIO_SCAN_BATCH_SIZE = 24;

function sameSecret(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function getPeriodFromDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return year && month ? `${year}-${month}` : '';
}

export function getPromiseReconciliationMonth(
  row: Pick<PromiseRecord, 'created_at' | 'valores_dinamicos'>,
): string {
  const values = row.valores_dinamicos || {};
  const scheduledForDate = String(values.scheduledForDate || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(scheduledForDate)) return scheduledForDate.slice(0, 7);
  const explicitMonth = String(values.periodMonth || '');
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(explicitMonth)) return explicitMonth;
  return getPeriodFromDate(row.created_at);
}

function parseAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let normalized = String(value ?? '').trim().replace(/[^\d,.-]/g, '');
  if (!normalized) return null;
  const comma = normalized.lastIndexOf(',');
  const period = normalized.lastIndexOf('.');
  if (comma >= 0 && period >= 0) {
    normalized = comma > period
      ? normalized.replace(/\./g, '').replace(',', '.')
      : normalized.replace(/,/g, '');
  } else if (comma >= 0) {
    normalized = /\d{3}$/.test(normalized.slice(comma + 1))
      ? normalized.replace(/,/g, '')
      : normalized.replace(',', '.');
  } else if (period >= 0 && /\d{3}$/.test(normalized.slice(period + 1))) {
    normalized = normalized.replace(/\./g, '');
  }
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

function isBalanceCleared(total: number, paid: number): boolean {
  return Math.round(Math.max(0, total - paid) * 100) <= 1;
}

function normalizeInvoiceStatus(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLocaleUpperCase('es-SV')
    .replace(/\s+/g, ' ');
}

function isVoidedInvoiceStatus(status: string): boolean {
  return ['ANULADO', 'ANULADA', 'CANCELADO', 'CANCELADA'].includes(status);
}

function isInvoiceFullyPaid(invoice: Record<string, unknown>): boolean {
  const status = normalizeInvoiceStatus(invoice.estado);
  if (status === 'PAGADO' || status === 'PAGADA' || status === 'PAID') return true;
  if (status.includes('PARCIAL')) {
    const total = parseAmount(invoice.valordoc);
    const paid = parseAmount(invoice.pago);
    return total !== null && paid !== null && isBalanceCleared(total, paid);
  }
  return false;
}

const PAID_INVOICE_STATUSES = ['PAGADO', 'PAGADA', 'PAID'];
const OPEN_INVOICE_STATUS_PREFIXES = [
  'PENDIENTE', 'POR PAGAR', 'NO PAGAD', 'UNPAID', 'OPEN', 'VENCID', 'ABIERT', 'EMITID', 'MOROS', 'ACTIV',
];

/**
 * Outstanding balance of one SAN invoice, or null when SAN did not give enough
 * data. Unlisted statuses fall back to valordoc - pago, the same numbers the
 * SAN screen shows, instead of discarding the whole client.
 */
function getSanInvoiceOutstanding(invoice: Record<string, unknown>): number | null {
  const status = normalizeInvoiceStatus(invoice.estado);
  if (isVoidedInvoiceStatus(status)) return 0;
  if (PAID_INVOICE_STATUSES.includes(status)) return 0;
  const total = parseAmount(invoice.valordoc);
  if (total === null) return null;
  const paid = parseAmount(invoice.pago);
  if (status.includes('PARCIAL')) {
    if (paid === null) return null;
    return isBalanceCleared(total, paid) ? 0 : Math.max(0, total - paid);
  }
  if (OPEN_INVOICE_STATUS_PREFIXES.some((prefix) => status.startsWith(prefix))) {
    return Math.max(0, total);
  }
  if (paid !== null) return isBalanceCleared(total, paid) ? 0 : Math.max(0, total - paid);
  return null;
}

function getSanDateKey(value: unknown): string {
  const dateKey = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey : '';
}

function getSanInvoiceIssueDate(invoice: Record<string, unknown>): string {
  return getSanDateKey(
    invoice.fechaEmision
    || invoice.fechaemision
    || invoice.fecha_emision
    || invoice.fecha_emision_factura,
  );
}

function getSanInvoiceDueDate(invoice: Record<string, unknown>): string {
  const dueDate = getSanDateKey(
    invoice.fechavence
    || invoice.fechaVence
    || invoice.fecha_vencimiento
    || invoice.fechaVencimiento,
  );
  if (!dueDate) return '';
  const parsed = Date.parse(`${dueDate}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === dueDate
    ? dueDate
    : '';
}

function shiftMonthKey(month: string, offset: number): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return '';
  const [year, monthNumber] = month.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, monthNumber - 1 + offset, 1));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function getPreviousInvoiceMonth(month: string): string {
  return shiftMonthKey(month, -1);
}

export function getSanInvoiceMonthsBeforeMonth(
  invoices: Record<string, unknown>[],
  month: string,
): string[] {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
  const invoiceMonths = new Set<string>();
  for (const invoice of invoices) {
    const status = normalizeInvoiceStatus(invoice.estado);
    if (isVoidedInvoiceStatus(status)) continue;
    const issueDate = getSanInvoiceIssueDate(invoice);
    if (!issueDate) continue;
    const invoiceMonth = issueDate.slice(0, 7);
    if (invoiceMonth < month) invoiceMonths.add(invoiceMonth);
  }
  return [...invoiceMonths].sort();
}

export function hasUnpaidSanInvoiceIssuedInMonth(
  invoices: Record<string, unknown>[],
  month: string,
): boolean | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
  let incomplete = false;
  for (const invoice of invoices) {
    if (isVoidedInvoiceStatus(normalizeInvoiceStatus(invoice.estado))) continue;
    const issueDate = getSanInvoiceIssueDate(invoice) || getSanInvoiceDueDate(invoice);
    if (!issueDate) {
      incomplete = true;
      continue;
    }
    if (issueDate.slice(0, 7) !== month) continue;
    const outstanding = getSanInvoiceOutstanding(invoice);
    if (outstanding === null) incomplete = true;
    else if (outstanding > 0.01) return true;
  }
  return incomplete ? null : false;
}

function getElSalvadorDateKey(date = new Date()): string {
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

export function isPromiseVerificationDue(promiseDate: string, today = getElSalvadorDateKey()): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(promiseDate)
    && /^\d{4}-\d{2}-\d{2}$/.test(today)
    && promiseDate < today;
}

function getMoraRange(daysArrears: number): string {
  if (daysArrears <= 30) return '0-30';
  if (daysArrears <= 60) return '31-60';
  if (daysArrears <= 90) return '61-90';
  if (daysArrears <= 120) return '91-120';
  return '120+';
}

export type SanPortfolioSnapshot = {
  totalDebt: number;
  daysArrears: number;
  moraRange: string;
};

/**
 * Builds the same outstanding-balance and maximum-overdue-day values shown by
 * Cliente 360 from SAN's invoice rows. Unknown invoice fields make the snapshot
 * unavailable instead of silently treating the client as debt-free.
 */
export function summarizeSanPortfolioInvoices(
  invoices: Record<string, unknown>[],
  asOfDate = getElSalvadorDateKey(),
): SanPortfolioSnapshot | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) return null;
  const asOfDay = Date.parse(`${asOfDate}T00:00:00Z`);
  if (!Number.isFinite(asOfDay)) return null;

  let totalDebt = 0;
  let daysArrears = 0;
  for (const invoice of invoices) {
    const outstanding = getSanInvoiceOutstanding(invoice);
    if (outstanding === null) return null;
    if (outstanding <= 0.01) continue;
    totalDebt += outstanding;
    const dueDate = getSanInvoiceDueDate(invoice) || getSanInvoiceIssueDate(invoice);
    if (!dueDate) return null;
    const dueDay = Date.parse(`${dueDate}T00:00:00Z`);
    if (!Number.isFinite(dueDay)) return null;
    daysArrears = Math.max(daysArrears, Math.min(365, Math.max(0, Math.floor((asOfDay - dueDay) / 86400000))));
  }

  const safeDebt = Number(totalDebt.toFixed(2));
  return {
    totalDebt: safeDebt,
    daysArrears,
    moraRange: getMoraRange(daysArrears),
  };
}

export function verifySanInvoicesForMonth(
  invoices: Record<string, unknown>[],
  month: string,
): SanMonthPaymentCheck {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return { status: 'unknown', amount: 0 };
  }
  const monthInvoices = invoices.filter((invoice) => {
    const issueDate = getSanInvoiceIssueDate(invoice) || getSanInvoiceDueDate(invoice);
    return issueDate.slice(0, 7) === month;
  });

  let amount = 0;
  for (const invoice of monthInvoices) {
    if (isVoidedInvoiceStatus(normalizeInvoiceStatus(invoice.estado))) continue;
    const outstanding = getSanInvoiceOutstanding(invoice);
    if (outstanding === null) return { status: 'unknown', amount: 0 };
    if (outstanding > 0.01) return { status: 'unpaid', amount: 0 };
    const total = parseAmount(invoice.valordoc);
    if (total !== null) amount += total;
  }

  // SAN's valid empty monthly result means there is no outstanding invoice balance
  // for that month; it is recorded as resolved with $0 recovered.
  return { status: 'paid', amount: Number(amount.toFixed(2)) };
}

function getOverdueSanBalanceStatus(
  invoices: Record<string, unknown>[],
  asOfDate: string,
): 'unpaid' | 'clear' | 'unknown' {
  let incomplete = false;
  for (const invoice of invoices) {
    const outstanding = getSanInvoiceOutstanding(invoice);
    if (outstanding === null) {
      incomplete = true;
      continue;
    }
    if (outstanding <= 0.01) continue;
    const dueDate = getSanInvoiceDueDate(invoice);
    if (!dueDate) {
      incomplete = true;
    } else if (dueDate <= asOfDate) {
      return 'unpaid';
    }
  }
  return incomplete ? 'unknown' : 'clear';
}

export function verifySanPromiseInvoicesForMonth(
  invoices: Record<string, unknown>[],
  month: string,
  asOfDate = getElSalvadorDateKey(),
): SanPromisePaymentCheck {
  if (
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)
    || !/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)
    || invoices.some((invoice) => !getSanInvoiceIssueDate(invoice))
  ) {
    return { status: 'unknown', amount: 0 };
  }

  const overdueBalanceStatus = getOverdueSanBalanceStatus(invoices, asOfDate);
  if (overdueBalanceStatus === 'unpaid') return { status: 'unpaid', amount: 0 };
  if (overdueBalanceStatus === 'unknown') return { status: 'unknown', amount: 0 };

  const monthInvoices = invoices.filter((invoice) =>
    getSanInvoiceIssueDate(invoice).slice(0, 7) === month,
  );
  let amount = 0;
  let hasFutureOutstandingInvoice = false;
  let nextAvailableOn = '';

  for (const invoice of monthInvoices) {
    const status = normalizeInvoiceStatus(invoice.estado);
    if (isVoidedInvoiceStatus(status)) continue;

    const total = parseAmount(invoice.valordoc);
    if (status === 'PAGADO' || status === 'PAGADA' || status === 'PAID') {
      if (total === null) return { status: 'unknown', amount: 0 };
      amount += total;
      continue;
    }

    let outstanding = 0;
    if (status.includes('PARCIAL')) {
      const paid = parseAmount(invoice.pago);
      if (total === null || paid === null) return { status: 'unknown', amount: 0 };
      if (isBalanceCleared(total, paid)) {
        amount += total;
        continue;
      }
      outstanding = Math.max(0, total - paid);
    } else if (status.startsWith('PENDIENTE') || ['POR PAGAR', 'NO PAGADO', 'UNPAID', 'OPEN'].includes(status)) {
      if (total === null) return { status: 'unknown', amount: 0 };
      outstanding = Math.max(0, total);
    } else {
      return { status: 'unknown', amount: 0 };
    }

    if (outstanding <= 0.01) continue;
    const dueDate = getSanInvoiceDueDate(invoice);
    if (!dueDate) return { status: 'unknown', amount: 0 };
    if (dueDate <= asOfDate) return { status: 'unpaid', amount: 0 };

    hasFutureOutstandingInvoice = true;
    const availableOn = new Date(Date.parse(`${dueDate}T00:00:00Z`) + 86400000)
      .toISOString()
      .slice(0, 10);
    if (!nextAvailableOn || availableOn < nextAvailableOn) nextAvailableOn = availableOn;
  }

  if (hasFutureOutstandingInvoice) {
    return {
      status: 'not_due',
      amount: 0,
      ...(nextAvailableOn ? { availableOn: nextAvailableOn } : {}),
    };
  }

  if (amount > 0) return { status: 'paid', amount: Number(amount.toFixed(2)) };
  return { status: 'not_due', amount: 0 };
}

export async function getInvoices(country: Country, clientCode: string): Promise<Record<string, unknown>[] | null> {
  const sanApiKey = String(process.env.SAN_API_KEY || '').trim();
  // SAN's invoice table is slow; a single short attempt was leaving most of the
  // portfolio "not verified" even though a manual lookup succeeds.
  for (let attempt = 0; attempt < SAN_ATTEMPTS; attempt += 1) {
    const url = new URL('https://san.red.com.sv/consultaIntegral/tablaFacturaR.html');
    url.searchParams.set('cliente', clientCode);
    url.searchParams.set('pais', country);
    url.searchParams.set('uniqid', Date.now().toString());
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SAN_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json, text/plain, */*',
          'User-Agent': 'Mozilla/5.0',
          ...(sanApiKey ? { 'X-API-KEY': sanApiKey } : {}),
        },
        signal: controller.signal,
        cache: 'no-store',
      });
      if (response.ok) {
        const payload = await response.json();
        if (Array.isArray(payload)) return payload as Record<string, unknown>[];
      } else if (![408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
        return null;
      }
    } catch {
      // Timeout or transient network failure: retry below.
    } finally {
      clearTimeout(timeout);
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  return null;
}

export async function verifySanClientPaid(country: Country, clientCode: string): Promise<boolean> {
  const invoices = await getInvoices(country, clientCode);
  return Boolean(invoices?.length && invoices.every(isInvoiceFullyPaid));
}

export async function verifySanClientMonthPaid(
  country: Country,
  clientCode: string,
  month: string,
): Promise<{ verified: boolean; amount: number }> {
  const result = await verifySanClientMonth(country, clientCode, month);
  return { verified: result.status === 'paid', amount: result.status === 'paid' ? result.amount : 0 };
}

export async function verifySanClientMonth(
  country: Country,
  clientCode: string,
  month: string,
): Promise<SanMonthPaymentCheck> {
  const invoices = await getInvoices(country, clientCode);
  if (!invoices) return { status: 'unknown', amount: 0 };
  return verifySanInvoicesForMonth(invoices, month);
}

export async function verifySanClientPromiseMonth(
  country: Country,
  clientCode: string,
  month: string,
  asOfDate = getElSalvadorDateKey(),
): Promise<SanPromisePaymentCheck> {
  const invoices = await getInvoices(country, clientCode);
  if (!invoices) return { status: 'unknown', amount: 0 };
  return verifySanPromiseInvoicesForMonth(invoices, month, asOfDate);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function getAllRows(pathWithoutRange: string): Promise<any[]> {
  const rows: any[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * MAX_ROWS;
    const separator = pathWithoutRange.includes('?') ? '&' : '?';
    const { body } = await supabaseRestRequest(
      `${pathWithoutRange}${separator}limit=${MAX_ROWS}&offset=${offset}`,
    );
    if (!Array.isArray(body)) throw new Error('SUPABASE_RESPONSE_INVALID');
    rows.push(...body);
    if (body.length < MAX_ROWS) return rows;
  }
  throw new Error('SUPABASE_RESULT_TOO_LARGE');
}

export function groupPromises(rows: PromiseRecord[]): ClientPeriod[] {
  const groups = new Map<string, ClientPeriod>();
  const latestByClientPeriod = new Map<string, { createdAt: number; id: string }>();
  rows.forEach((row) => {
    const clientCode = String(row.clientes?.codigo || '').trim();
    const country = row.clientes?.pais;
    if (!clientCode || (country !== 'SV' && country !== 'GT')) return;

    const month = getPromiseReconciliationMonth(row);
    if (!month) return;

    const key = `${country}:${clientCode}`;
    const group = groups.get(key) || { country, clientCode, periods: new Map<string, number>() };
    const periodKey = `${key}:${month}`;
    const createdAt = Date.parse(row.created_at) || 0;
    const latest = latestByClientPeriod.get(periodKey);
    if (
      latest
      && (createdAt < latest.createdAt || (createdAt === latest.createdAt && row.id <= latest.id))
    ) {
      groups.set(key, group);
      return;
    }
    const amount = parseAmount(row.monto_comprometido) || 0;
    group.periods.set(month, amount);
    group.latestPromise = row;
    latestByClientPeriod.set(periodKey, { createdAt, id: row.id });
    groups.set(key, group);
  });
  return Array.from(groups.values());
}

function latestPromiseRows(rows: PromiseRecord[]): PromiseRecord[] {
  const latest = new Map<string, PromiseRecord>();
  for (const row of rows) {
    const clientCode = String(row.clientes?.codigo || '').trim().toUpperCase();
    const country = row.clientes?.pais;
    if (!clientCode || (country !== 'SV' && country !== 'GT')) continue;
    const key = `${country}:${clientCode}`;
    const current = latest.get(key);
    const createdAt = Date.parse(row.created_at) || 0;
    const currentCreatedAt = Date.parse(current?.created_at || '') || 0;
    if (
      !current
      || createdAt > currentCreatedAt
      || (createdAt === currentCreatedAt && row.id > current.id)
    ) {
      latest.set(key, row);
    }
  }
  return [...latest.values()];
}

function elSalvadorTodayKey(): string {
  return getElSalvadorDateKey();
}

async function persistPromiseVerification(
  promise: PromiseRecord,
  status: 'paid' | 'unpaid',
  verifiedAt: string,
  amount: number,
): Promise<void> {
  const values = promise.valores_dinamicos && typeof promise.valores_dinamicos === 'object'
    ? promise.valores_dinamicos
    : {};
  await supabaseRestRequest(
    `bitacora_gestiones?id=eq.${encodeURIComponent(promise.id)}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        valores_dinamicos: {
          ...values,
          promiseVerificationStatus: status,
          promiseVerifiedAt: verifiedAt,
          promiseVerifiedAmount: amount,
        },
      }),
    },
  );
  if (status === 'paid') await closeOpenEscalationsForClient(promise.cliente_id);
}

function getCurrentElSalvadorMonth(): string {
  return getElSalvadorDateKey().slice(0, 7);
}

async function getCurrentPortfolioGroups(
  month: string,
  country?: Country,
): Promise<ClientPeriod[]> {
  const groups = new Map<string, ClientPeriod>();
  const countries: Country[] = country ? [country] : ['SV', 'GT'];
  const portfolios = await Promise.all(
    countries.map((selectedCountry) => getSapPortfolioAssignmentRows(selectedCountry)),
  );
  for (let index = 0; index < countries.length; index += 1) {
    const selectedCountry = countries[index];
    for (const row of portfolios[index].assignments) {
      const clientCode = String(row.codigo_cliente || '').trim().toUpperCase();
      if (!clientCode) continue;
      const key = `${selectedCountry}:${clientCode}`;
      if (!groups.has(key)) {
        groups.set(key, {
          country: selectedCountry,
          clientCode,
          periods: new Map([[month, 0]]),
        });
      }
    }
  }
  return [...groups.values()];
}

async function loadMonthlyStates(months: string[], country?: Country) {
  const uniqueMonths = [...new Set(months.filter((month) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month)))];
  if (uniqueMonths.length === 0) return new Map<string, Record<string, unknown>>();
  const params = new URLSearchParams({
    select: 'pais,codigo_cliente,mes_periodo,estado,monto_recuperado,verificado_en,updated_at,tiene_facturas_mes,facturas_mes_verificado_en',
    mes_periodo: uniqueMonths.length === 1
      ? `eq.${uniqueMonths[0]}`
      : `in.(${uniqueMonths.join(',')})`,
    order: 'updated_at.asc',
  });
  if (country) params.set('pais', `eq.${country}`);
  const rows = await getAllRows(`estado_cartera_mensual?${params.toString()}`);
  return new Map(rows.map((row) => [
    `${row.pais}:${String(row.codigo_cliente || '').trim().toUpperCase()}:${row.mes_periodo}`,
    row,
  ]));
}

async function loadPriorInvoiceMonthFlags(groups: ClientPeriod[], beforeMonth: string) {
  const monthsByClient = new Map<string, Set<string>>();
  const codesByCountry = new Map<Country, string[]>();
  for (const group of groups) {
    const codes = codesByCountry.get(group.country) || [];
    codes.push(group.clientCode);
    codesByCountry.set(group.country, codes);
  }

  for (const [country, codes] of codesByCountry) {
    for (let index = 0; index < codes.length; index += 100) {
      const params = new URLSearchParams({
        select: 'pais,codigo_cliente,mes_periodo',
        pais: `eq.${country}`,
        codigo_cliente: `in.(${codes.slice(index, index + 100).join(',')})`,
        mes_periodo: `lt.${beforeMonth}`,
        tiene_facturas_mes: 'eq.true',
        facturas_mes_verificado_en: 'not.is.null',
        order: 'mes_periodo.asc,codigo_cliente.asc',
      });
      const rows = await getAllRows(`estado_cartera_mensual?${params.toString()}`);
      for (const row of rows) {
        const key = `${row.pais}:${String(row.codigo_cliente || '').trim().toUpperCase()}`;
        const months = monthsByClient.get(key) || new Set<string>();
        months.add(String(row.mes_periodo || ''));
        monthsByClient.set(key, months);
      }
    }
  }
  return monthsByClient;
}

async function loadPortfolioClientRows(groups: ClientPeriod[]) {
  const rowsByKey = new Map<string, Record<string, unknown>>();
  const groupedCodes = new Map<Country, string[]>();
  groups.forEach((group) => {
    const codes = groupedCodes.get(group.country) || [];
    codes.push(group.clientCode);
    groupedCodes.set(group.country, codes);
  });
  for (const [country, codes] of groupedCodes) {
    for (let index = 0; index < codes.length; index += 100) {
      const params = new URLSearchParams({
        select: 'codigo,total_deuda,dias_mora,rango_mora',
        pais: `eq.${country}`,
        codigo: `in.(${codes.slice(index, index + 100).join(',')})`,
        limit: '1000',
      });
      const rows = await getAllRows(`clientes?${params.toString()}`);
      rows.forEach((row) => {
        const code = String(row.codigo || '').trim().toUpperCase();
        if (code) rowsByKey.set(`${country}:${code}`, row);
      });
    }
  }
  return rowsByKey;
}

export async function scanAssignedPortfolioBalances(
  country?: Country,
  assignedClientCodes?: Set<string>,
) {
  const month = getCurrentElSalvadorMonth();
  if (!month) throw new Error('CURRENT_MONTH_UNAVAILABLE');
  const [groups, stateByKey] = await Promise.all([
    assignedClientCodes && country
      ? Promise.resolve([...new Set([...assignedClientCodes]
        .map((code) => String(code || '').trim().toUpperCase())
        .filter(Boolean))]
        .map((clientCode) => ({
          country,
          clientCode,
          periods: new Map([[month, 0]]),
        })))
      : getCurrentPortfolioGroups(month, country),
    loadMonthlyStates([month], country),
  ]);
  const [clientRowsByKey, priorInvoiceMonthsByClient] = await Promise.all([
    loadPortfolioClientRows(groups),
    loadPriorInvoiceMonthFlags(groups, month),
  ]);
  groups.sort((left, right) => {
    const leftState = stateByKey.get(`${left.country}:${left.clientCode}:${month}`);
    const rightState = stateByKey.get(`${right.country}:${right.clientCode}:${month}`);
    const leftAttempt = Date.parse(String(leftState?.updated_at || '')) || 0;
    const rightAttempt = Date.parse(String(rightState?.updated_at || '')) || 0;
    return leftAttempt - rightAttempt
      || `${left.country}:${left.clientCode}`.localeCompare(`${right.country}:${right.clientCode}`);
  });

  let checked = 0;
  let resolved = 0;
  let pending = 0;
  let unavailable = 0;
  let moraUpdated = 0;
  for (let index = 0; index < groups.length; index += PORTFOLIO_SCAN_BATCH_SIZE) {
    const batch = groups.slice(index, index + PORTFOLIO_SCAN_BATCH_SIZE);
    const results = await mapWithConcurrency(batch, SAN_CONCURRENCY, async (group) => {
      const invoices = await getInvoices(group.country, group.clientCode);
      const previous = stateByKey.get(`${group.country}:${group.clientCode}:${month}`);
      if (!invoices) {
        return {
          group,
          previous,
          invoices: null,
          currentMonthInvoice: null,
          status: 'unknown' as const,
          amount: Number(previous?.monto_recuperado) || 0,
          snapshot: null,
        };
      }
      const monthCheck = verifySanInvoicesForMonth(invoices, month);
      const snapshot = summarizeSanPortfolioInvoices(invoices);
      return {
        group,
        previous,
        invoices,
        currentMonthInvoice: hasUnpaidSanInvoiceIssuedInMonth(invoices, month),
        status: monthCheck.status,
        amount: monthCheck.amount,
        snapshot,
      };
    });

    const attemptedAt = new Date().toISOString();
    const monthlyRows: Array<Record<string, unknown>> = [];
    const clientUpdates: Array<{ group: ClientPeriod; snapshot: SanPortfolioSnapshot }> = [];
    const snapshotSyncedByKey = new Map<string, boolean>();
    for (const result of results) {
      checked += 1;
      if (result.status === 'unknown' || !result.snapshot) unavailable += 1;
      // A month without SAN invoices yet (e.g. day 1) is not a payment while
      // older invoices are still outstanding.
      const resolvedNow = result.status === 'paid'
        && (!result.snapshot || result.snapshot.totalDebt <= 0.01);
      const state = result.status === 'unknown'
        ? String(result.previous?.estado || 'Pendiente')
        : resolvedNow ? 'Resuelto' : 'Pendiente';
      if (state === 'Resuelto') resolved += 1;
      else if (result.status === 'unpaid') pending += 1;

      monthlyRows.push({
        pais: result.group.country,
        codigo_cliente: result.group.clientCode,
        mes_periodo: month,
        estado: state,
        monto_recuperado: result.status === 'unknown'
          ? Number(result.previous?.monto_recuperado) || 0
          : result.amount,
        verificado_en: result.status === 'unknown'
          ? result.previous?.verificado_en || null
          : attemptedAt,
        tiene_facturas_mes: result.currentMonthInvoice
          ?? (result.invoices ? null : result.previous?.tiene_facturas_mes)
          ?? null,
        facturas_mes_verificado_en: result.currentMonthInvoice === null
          ? result.invoices
            ? attemptedAt
            : result.previous?.facturas_mes_verificado_en || null
          : attemptedAt,
        updated_at: attemptedAt,
      });

      if (result.snapshot && result.status !== 'unknown') {
        const previousClient = clientRowsByKey.get(`${result.group.country}:${result.group.clientCode}`);
        if (!previousClient) {
          snapshotSyncedByKey.set(`${result.group.country}:${result.group.clientCode}`, false);
        } else {
          // Refresh updated_at alongside SAN's values so cartera can distinguish
          // a new, verified mora snapshot from older database values.
          clientUpdates.push({ group: result.group, snapshot: result.snapshot });
        }
      }
    }

    const invoiceHistoryRows: Array<Record<string, unknown>> = [];
    for (const result of results) {
      if (!result.invoices) continue;
      const clientKey = `${result.group.country}:${result.group.clientCode}`;
      const invoiceMonths = new Set([
        ...(priorInvoiceMonthsByClient.get(clientKey) || []),
        ...getSanInvoiceMonthsBeforeMonth(result.invoices, month),
      ]);
      for (const invoiceMonth of invoiceMonths) {
        const hasUnpaidInvoice = hasUnpaidSanInvoiceIssuedInMonth(result.invoices, invoiceMonth);
        invoiceHistoryRows.push({
          pais: result.group.country,
          codigo_cliente: result.group.clientCode,
          mes_periodo: invoiceMonth,
          tiene_facturas_mes: hasUnpaidInvoice,
          facturas_mes_verificado_en: attemptedAt,
          updated_at: attemptedAt,
        });
      }
    }

    const updateResults = await mapWithConcurrency(clientUpdates, 8, async ({ group, snapshot }) => {
      try {
        await supabaseRestRequest(
          `clientes?pais=eq.${group.country}&codigo=eq.${encodeURIComponent(group.clientCode)}`,
          {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              total_deuda: snapshot.totalDebt,
              dias_mora: snapshot.daysArrears,
              rango_mora: snapshot.moraRange,
              prioridad: snapshot.daysArrears > 90 ? 'Alta' : snapshot.daysArrears > 30 ? 'Media' : 'Normal',
              updated_at: attemptedAt,
            }),
          },
        );
        return { key: `${group.country}:${group.clientCode}`, updated: true };
      } catch {
        return { key: `${group.country}:${group.clientCode}`, updated: false };
      }
    });
    updateResults.forEach((result) => {
      snapshotSyncedByKey.set(result.key, result.updated);
      if (result.updated) moraUpdated += 1;
    });

    results.forEach((result, resultIndex) => {
      const key = `${result.group.country}:${result.group.clientCode}`;
      if (result.status === 'unknown') {
        monthlyRows[resultIndex].verificado_en = result.previous?.verificado_en || null;
      } else if (result.snapshot && snapshotSyncedByKey.get(key)) {
        monthlyRows[resultIndex].verificado_en = attemptedAt;
      } else {
        monthlyRows[resultIndex].verificado_en = result.previous?.verificado_en || null;
      }
    });
    for (let rowIndex = 0; rowIndex < invoiceHistoryRows.length; rowIndex += 100) {
      await supabaseRestRequest(
        'estado_cartera_mensual?on_conflict=pais,codigo_cliente,mes_periodo',
        {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(invoiceHistoryRows.slice(rowIndex, rowIndex + 100)),
        },
      );
    }
    for (let rowIndex = 0; rowIndex < monthlyRows.length; rowIndex += 100) {
      await supabaseRestRequest(
        'estado_cartera_mensual?on_conflict=pais,codigo_cliente,mes_periodo',
        {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(monthlyRows.slice(rowIndex, rowIndex + 100)),
        },
      );
    }

    batch.forEach((group, offset) => {
      const result = results[offset];
      stateByKey.set(`${group.country}:${group.clientCode}:${month}`, {
        pais: group.country,
        codigo_cliente: group.clientCode,
        mes_periodo: month,
        estado: result.status === 'unknown'
          ? String(result.previous?.estado || 'Pendiente')
          : result.status === 'paid' && (!result.snapshot || result.snapshot.totalDebt <= 0.01)
            ? 'Resuelto'
            : 'Pendiente',
        monto_recuperado: result.status === 'unknown'
          ? Number(result.previous?.monto_recuperado) || 0
          : result.amount,
        verificado_en: monthlyRows[offset].verificado_en,
        tiene_facturas_mes: result.currentMonthInvoice
          ?? (result.invoices ? null : result.previous?.tiene_facturas_mes)
          ?? null,
        facturas_mes_verificado_en: result.currentMonthInvoice === null
          ? result.invoices
            ? attemptedAt
            : result.previous?.facturas_mes_verificado_en || null
          : attemptedAt,
        updated_at: attemptedAt,
      });
    });
  }
  return { month, assignedClients: groups.length, checked, resolved, pending, unavailable, moraUpdated };
}

/**
 * Automatically verifies overdue unverified payment promises (deadline before
 * today in El Salvador time) against SAN for a scoped set of client codes.
 * Marks paid promises as resolved and unpaid ones as `unpaid` so they return
 * to today's daily agenda as priority follow-ups without requiring manual sync.
 */
export async function verifyDuePromisesForClients(
  country: Country,
  clientCodes: Iterable<string>,
  todayKey = elSalvadorTodayKey(),
): Promise<{ checked: number; paid: number; unpaid: number; unavailable: number }> {
  const normalizedCodes = [...new Set(
    [...clientCodes]
      .map((code) => String(code || '').trim().toUpperCase())
      .filter(Boolean),
  )];
  if (normalizedCodes.length === 0) {
    return { checked: 0, paid: 0, unpaid: 0, unavailable: 0 };
  }

  const agreementRows: PromiseRecord[] = [];
  for (let index = 0; index < normalizedCodes.length; index += 100) {
    const chunk = normalizedCodes.slice(index, index + 100);
    const params = new URLSearchParams({
      select: 'id,cliente_id,acuerdo,monto_comprometido,fecha_limite_pago,created_at,valores_dinamicos,clientes!inner(codigo,pais)',
      contacto_exitoso: 'in.("Si","Sí")',
      validacion_exitosa: 'eq.true',
      acuerdo: 'in.("Promesa de Pago","Negociación de Cuotas")',
      fecha_limite_pago: `lt.${todayKey}`,
      'clientes.pais': `eq.${country}`,
      'clientes.codigo': `in.(${chunk.join(',')})`,
      order: 'created_at.desc,id.desc',
    });
    const page = await getAllRows(`bitacora_gestiones?${params.toString()}`);
    agreementRows.push(...(page as PromiseRecord[]));
  }

  // Keep every unverified due promise row per client (e.g. both an agent's
  // promise and a later admin promise on an escalated account) so separating
  // admin and agent histories never leaves an agent's due promise unverified.
  const unverifiedDuePromises = agreementRows.filter((row) => {
    const promiseDate = String(row.fecha_limite_pago || '').slice(0, 10);
    if (!isPromiseVerificationDue(promiseDate, todayKey)) return false;
    const status = String(row.valores_dinamicos?.promiseVerificationStatus || '');
    return status !== 'paid' && status !== 'unpaid';
  });
  if (unverifiedDuePromises.length === 0) {
    return { checked: 0, paid: 0, unpaid: 0, unavailable: 0 };
  }

  const promisesByClientMonth = new Map<string, PromiseRecord[]>();
  unverifiedDuePromises.forEach((row) => {
    const clientCode = String(row.clientes?.codigo || '').trim().toUpperCase();
    const rowCountry = row.clientes?.pais;
    const month = getPromiseReconciliationMonth(row);
    if (!clientCode || (rowCountry !== 'SV' && rowCountry !== 'GT') || !month) return;
    const key = `${rowCountry}:${clientCode}:${month}`;
    const list = promisesByClientMonth.get(key) || [];
    list.push(row);
    promisesByClientMonth.set(key, list);
  });

  const groups = groupPromises(unverifiedDuePromises);
  let checked = 0;
  let paid = 0;
  let unpaid = 0;
  let unavailable = 0;
  const stateRows: Array<Record<string, unknown>> = [];
  const promiseChecks: Array<{
    promise: PromiseRecord;
    status: 'paid' | 'unpaid';
    amount: number;
    verifiedAt: string;
  }> = [];

  await mapWithConcurrency(groups, SAN_CONCURRENCY, async (group) => {
    const invoices = await getInvoices(group.country, group.clientCode);
    checked += 1;
    if (!invoices) {
      unavailable += 1;
      return;
    }

    const snapshot = summarizeSanPortfolioInvoices(invoices, todayKey);
    const verifiedAt = new Date().toISOString();
    if (snapshot) {
      try {
        await supabaseRestRequest(
          `clientes?pais=eq.${encodeURIComponent(group.country)}&codigo=eq.${encodeURIComponent(group.clientCode)}`,
          {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              total_deuda: snapshot.totalDebt,
              dias_mora: snapshot.daysArrears,
              rango_mora: snapshot.moraRange,
              updated_at: verifiedAt,
            }),
          },
        );
      } catch {
        // Keep verifying the promise even if the client snapshot patch fails.
      }
    }

    for (const month of group.periods.keys()) {
      const invoiceMonth = getPreviousInvoiceMonth(month);
      const monthCheck = verifySanPromiseInvoicesForMonth(invoices, invoiceMonth, todayKey);
      if (monthCheck.status === 'not_due') continue;
      const monthPromises = promisesByClientMonth.get(
        `${group.country}:${group.clientCode.trim().toUpperCase()}:${month}`,
      ) || (group.latestPromise ? [group.latestPromise] : []);
      if (monthCheck.status === 'unknown' || monthPromises.length === 0) {
        unavailable += 1;
        continue;
      }
      for (const promise of monthPromises) {
        promiseChecks.push({
          promise,
          status: monthCheck.status,
          amount: monthCheck.amount,
          verifiedAt,
        });
      }
      if (monthCheck.status === 'unpaid') {
        unpaid += 1;
        stateRows.push({
          pais: group.country,
          codigo_cliente: group.clientCode,
          mes_periodo: month,
          estado: 'Pendiente',
          monto_recuperado: 0,
          verificado_en: verifiedAt,
          updated_at: verifiedAt,
        });
      } else {
        paid += 1;
        stateRows.push({
          pais: group.country,
          codigo_cliente: group.clientCode,
          mes_periodo: month,
          estado: 'Resuelto',
          monto_recuperado: monthCheck.amount,
          verificado_en: verifiedAt,
          updated_at: verifiedAt,
        });
      }
    }
  });

  for (let index = 0; index < stateRows.length; index += 100) {
    await supabaseRestRequest(
      'estado_cartera_mensual?on_conflict=pais,codigo_cliente,mes_periodo',
      {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(stateRows.slice(index, index + 100)),
      },
    );
  }

  await mapWithConcurrency(promiseChecks, 8, async (check) => {
    try {
      await persistPromiseVerification(
        check.promise,
        check.status,
        check.verifiedAt,
        check.status === 'paid' ? check.amount : 0,
      );
    } catch {
      unavailable += 1;
    }
  });

  return { checked, paid, unpaid, unavailable };
}

export interface ReconcileAllDuePromisesResult {
  checked: number;
  recovered: number;
  reopened: number;
  notFullyPaid: number;
  notDue: number;
  unavailable: number;
}

export async function reconcileAllDuePromises(
  todayKey = elSalvadorTodayKey(),
): Promise<ReconcileAllDuePromisesResult> {
  const agreementsQuery = new URLSearchParams({
    select: 'id,cliente_id,acuerdo,monto_comprometido,fecha_limite_pago,created_at,valores_dinamicos,clientes!inner(codigo,pais)',
    contacto_exitoso: 'in.("Si","Sí")',
    validacion_exitosa: 'eq.true',
    acuerdo: 'in.("Promesa de Pago","Negociación de Cuotas")',
    fecha_limite_pago: 'not.is.null',
    order: 'created_at.desc,id.desc',
  });
  const agreementRows = await getAllRows(`bitacora_gestiones?${agreementsQuery.toString()}`);

  const resolvedQuery = new URLSearchParams({
    select: 'pais,codigo_cliente,mes_periodo',
    estado: 'eq.Resuelto',
  });
  const resolvedRows = await getAllRows(`estado_cartera_mensual?${resolvedQuery.toString()}`);
  const alreadyResolved = new Set(
    resolvedRows.map((row) => `${row.pais}:${row.codigo_cliente}:${row.mes_periodo}`),
  );
  const duePromiseRows = (agreementRows as PromiseRecord[]).filter((row) => {
    const promiseDate = String(row.fecha_limite_pago || '').slice(0, 10);
    return isPromiseVerificationDue(promiseDate, todayKey);
  });

  const promisesByClientMonth = new Map<string, PromiseRecord[]>();
  duePromiseRows.forEach((row) => {
    const clientCode = String(row.clientes?.codigo || '').trim().toUpperCase();
    const rowCountry = row.clientes?.pais;
    const month = getPromiseReconciliationMonth(row);
    if (!clientCode || (rowCountry !== 'SV' && rowCountry !== 'GT') || !month) return;
    const key = `${rowCountry}:${clientCode}:${month}`;
    const list = promisesByClientMonth.get(key) || [];
    list.push(row);
    promisesByClientMonth.set(key, list);
  });

  const groups = groupPromises(duePromiseRows);

  let checked = 0;
  let unavailable = 0;
  let notDue = 0;
  let notFullyPaid = 0;
  let reopened = 0;
  const stateRows: Array<Record<string, unknown>> = [];
  const promiseChecks = new Map<string, {
    promise: PromiseRecord;
    status: 'paid' | 'unpaid';
    amount: number;
    verifiedAt: string;
  }>();
  let recovered = 0;

  await mapWithConcurrency(groups, SAN_CONCURRENCY, async (group) => {
    const invoices = await getInvoices(group.country, group.clientCode);
    checked += 1;
    if (!invoices) {
      unavailable += 1;
      return;
    }

    const verifiedAt = new Date().toISOString();
    let verifiedAnyMonth = false;
    for (const month of group.periods.keys()) {
      const key = `${group.country}:${group.clientCode.trim().toUpperCase()}:${month}`;
      const invoiceMonth = getPreviousInvoiceMonth(month);
      const monthCheck = verifySanPromiseInvoicesForMonth(invoices, invoiceMonth, todayKey);
      if (monthCheck.status === 'not_due') {
        notDue += 1;
        continue;
      }
      const monthPromises = promisesByClientMonth.get(key)
        || (group.latestPromise ? [group.latestPromise] : []);
      if (monthCheck.status === 'unknown' || monthPromises.length === 0) {
        unavailable += 1;
        continue;
      }
      verifiedAnyMonth = true;
      for (const promise of monthPromises) {
        promiseChecks.set(promise.id, {
          promise,
          status: monthCheck.status,
          amount: monthCheck.amount,
          verifiedAt,
        });
      }
      if (monthCheck.status === 'unpaid') {
        notFullyPaid += 1;
        stateRows.push({
          pais: group.country,
          codigo_cliente: group.clientCode,
          mes_periodo: month,
          estado: 'Pendiente',
          monto_recuperado: 0,
          verificado_en: verifiedAt,
          updated_at: verifiedAt,
        });
        if (alreadyResolved.has(key)) reopened += 1;
        continue;
      }

      stateRows.push({
        pais: group.country,
        codigo_cliente: group.clientCode,
        mes_periodo: month,
        estado: 'Resuelto',
        monto_recuperado: monthCheck.amount,
        verificado_en: verifiedAt,
        updated_at: verifiedAt,
      });
      if (!alreadyResolved.has(key)) recovered += 1;
    }

    if (verifiedAnyMonth) {
      const snapshot = summarizeSanPortfolioInvoices(invoices, todayKey);
      if (snapshot) {
        try {
          await supabaseRestRequest(
            `clientes?pais=eq.${encodeURIComponent(group.country)}&codigo=eq.${encodeURIComponent(group.clientCode)}`,
            {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({
                total_deuda: snapshot.totalDebt,
                dias_mora: snapshot.daysArrears,
                rango_mora: snapshot.moraRange,
                updated_at: verifiedAt,
              }),
            },
          );
        } catch {
          // Keep reconciling promise rows even if the live client snapshot patch fails.
        }
      }
    }
  });

  for (let index = 0; index < stateRows.length; index += 100) {
    const batch = stateRows.slice(index, index + 100);
    await supabaseRestRequest(
      'estado_cartera_mensual?on_conflict=pais,codigo_cliente,mes_periodo',
      {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(batch),
      },
    );
  }

  await mapWithConcurrency([...promiseChecks.values()], 8, async (check) => {
    try {
      await persistPromiseVerification(
        check.promise,
        check.status,
        check.verifiedAt,
        check.status === 'paid' ? check.amount : 0,
      );
    } catch {
      unavailable += 1;
    }
  });

  return { checked, recovered, reopened, notFullyPaid, notDue, unavailable };
}

let duePromiseReconciliationTimer: ReturnType<typeof setInterval> | null = null;
let duePromiseReconciliationStartupTimer: ReturnType<typeof setTimeout> | null = null;
let duePromiseReconciliationInFlight = false;

export function startDuePromiseReconciliationJob(
  intervalMs = 30 * 60 * 1000,
  startupDelayMs = 15 * 1000,
): void {
  if (duePromiseReconciliationTimer || duePromiseReconciliationStartupTimer) return;

  const runOnce = async () => {
    if (duePromiseReconciliationInFlight) return;
    duePromiseReconciliationInFlight = true;
    try {
      const result = await reconcileAllDuePromises();
      console.log(
        `[cron:promesas] checked=${result.checked} recovered=${result.recovered} unpaid=${result.notFullyPaid} unavailable=${result.unavailable}`,
      );
    } catch (error) {
      console.error('[cron:promesas] Reconciliation run failed:', error instanceof Error ? error.message : String(error));
    } finally {
      duePromiseReconciliationInFlight = false;
    }
  };

  duePromiseReconciliationStartupTimer = setTimeout(() => {
    duePromiseReconciliationStartupTimer = null;
    void runOnce();
  }, startupDelayMs);
  duePromiseReconciliationStartupTimer.unref?.();

  duePromiseReconciliationTimer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  duePromiseReconciliationTimer.unref?.();
}

export async function runPaymentReconciliation(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (String(req.method || '').toUpperCase() !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  const expectedSecret = process.env.CRON_SECRET || '';
  const authorization = String(req.headers?.authorization || req.headers?.Authorization || '');
  const suppliedSecret = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || '';
  if (!expectedSecret) {
    return res.status(503).json({ success: false, error: 'CRON_SECRET_NOT_CONFIGURED' });
  }
  if (!suppliedSecret || !sameSecret(suppliedSecret, expectedSecret)) {
    return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
  }

  try {
    const requestPath = [
      Array.isArray(req.query?.path) ? req.query.path.join('/') : String(req.query?.path || ''),
      String(req.url || '').split('?')[0],
    ].join(' ');
    const isMidnightRun = requestPath.includes('reconciliar-pagos-medianoche');
    const {
      checked,
      recovered,
      reopened,
      notFullyPaid,
      notDue,
      unavailable,
    } = await reconcileAllDuePromises();

    let pbxTranscriptions: Record<string, unknown> | null = null;
    if (isMidnightRun) {
      try {
        pbxTranscriptions = await reconcilePbxTranscriptions();
      } catch {
        pbxTranscriptions = { success: false, error: 'PBX_TRANSCRIPT_RECONCILIATION_FAILED' };
      }
    }

    let portfolioScan: Record<string, unknown> | null = null;
    if (isMidnightRun) {
      try {
        portfolioScan = { success: true, ...(await scanAssignedPortfolioBalances()) };
      } catch {
        portfolioScan = { success: false, error: 'PORTFOLIO_SCAN_FAILED' };
      }
    }

    return res.status(200).json({
      success: true,
      checked,
      recovered,
      reopened,
      notFullyPaid,
      notDue,
      unavailable,
      ...(portfolioScan ? { portfolioScan } : {}),
      ...(pbxTranscriptions ? { pbxTranscriptions } : {}),
      ranAt: new Date().toISOString(),
    });
  } catch {
    return res.status(502).json({ success: false, error: 'PAYMENT_RECONCILIATION_FAILED' });
  }
}
