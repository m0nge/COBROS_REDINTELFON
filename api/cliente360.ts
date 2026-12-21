// API proxy for SAN Cliente 360 & DTE Facturación
import {
  assertAgentClientAccess,
  authenticateAgentRequest,
  respondAuthError,
} from '../server/supabaseAuth.js';

const SAN_CORE_CACHE_TTL_MS = 3 * 60 * 1000;
const SAN_SECONDARY_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_SAN_CACHE_ENTRIES = 500;
const sanCache = new Map<string, {
  timestamp: number;
  data: any;
  loadedAt: Record<string, number>;
}>();
const inFlightRequests = new Map<string, Promise<any>>();
const sanApiKey = String(process.env.SAN_API_KEY || '').trim();

function sectionCacheTtlMs(sectionName: string): number {
  return sectionName === 'core' ? SAN_CORE_CACHE_TTL_MS : SAN_SECONDARY_CACHE_TTL_MS;
}

function pruneSanCache(now: number) {
  if (sanCache.size <= MAX_SAN_CACHE_ENTRIES) return;
  for (const [key, entry] of sanCache.entries()) {
    if (now - entry.timestamp >= SAN_SECONDARY_CACHE_TTL_MS) {
      sanCache.delete(key);
    }
  }
  while (sanCache.size > MAX_SAN_CACHE_ENTRIES) {
    const oldestKey = sanCache.keys().next().value;
    if (!oldestKey) break;
    sanCache.delete(oldestKey);
  }
}

type SanFetchResult =
  | { ok: true; data: any }
  | { ok: false; error: string };

async function fetchSanSubEndpoint(endpoint: string, cliente: string, pais: string, timeoutMs = 25000) {
  if (!sanApiKey) {
    return { ok: false, error: 'Falta configurar SAN_API_KEY en el servidor de la aplicación.' } satisfies SanFetchResult;
  }

  const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const uniqid = Date.now().toString();
      const url = `https://san.red.com.sv/consultaIntegral/${endpoint}?cliente=${encodeURIComponent(cliente)}&pais=${pais}&uniqid=${uniqid}`;
      const resp = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Accept': 'application/json, text/plain, */*',
          'X-API-KEY': sanApiKey,
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        if (attempt === 0 && retryableStatuses.has(resp.status)) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        return { ok: false, error: `SAN respondió HTTP ${resp.status} en ${endpoint}.` } satisfies SanFetchResult;
      }
      try {
        return { ok: true, data: await resp.json() } satisfies SanFetchResult;
      } catch {
        return { ok: false, error: `SAN devolvió una respuesta que no es JSON en ${endpoint}.` } satisfies SanFetchResult;
      }
    } catch (error: any) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      const detail = controller.signal.aborted
        ? 'se agotó el tiempo de espera'
        : 'falló la conexión';
      return { ok: false, error: `SAN ${detail} en ${endpoint}${error?.cause?.code ? ` (${error.cause.code})` : ''}.` } satisfies SanFetchResult;
    } finally {
      clearTimeout(timeout);
    }
  }

  return { ok: false, error: `No se pudo completar la consulta de SAN en ${endpoint}.` } satisfies SanFetchResult;
}

function parseSanAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const normalized = String(value ?? '').trim().replace(/,/g, '').replace(/[^\d.-]/g, '');
  if (!normalized) return null;
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

function normalizeSanInvoiceStatus(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

const OPEN_INVOICE_STATUS_PREFIXES = [
  'PENDIENTE', 'POR PAGAR', 'NO PAGAD', 'UNPAID', 'OPEN', 'VENCID', 'ABIERT', 'EMITID', 'MOROS', 'ACTIV',
];

function isVoidedSanInvoiceStatus(status: string): boolean {
  return ['ANULADO', 'ANULADA', 'CANCELADO', 'CANCELADA'].includes(status);
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (String(req.method || '').toUpperCase() !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  let context;
  try {
    context = await authenticateAgentRequest(req);
  } catch (error) {
    return respondAuthError(res, error);
  }

  const queryCliente = req.query?.cliente || (req.url && new URL(req.url, 'http://localhost').searchParams.get('cliente')) || '';
  const cliente = String(queryCliente).trim();
  const queryPais = req.query?.pais || (req.url && new URL(req.url, 'http://localhost').searchParams.get('pais')) || context.agent.pais;
  const pais = String(queryPais).toUpperCase();
  const queryRefresh = req.query?.refresh
    || (req.url && new URL(req.url, 'http://localhost').searchParams.get('refresh'))
    || '';
  const forceRefresh = ['1', 'true', 'yes'].includes(String(queryRefresh).toLowerCase());
  const querySection = req.query?.section
    || (req.url && new URL(req.url, 'http://localhost').searchParams.get('section'))
    || 'all';
  const section = String(querySection).toLowerCase();
  const supportedSections = ['all', 'core', 'info', 'anexos', 'servicios', 'pagos', 'equipos'];

  if (!cliente) {
    return res.status(400).json({ success: false, error: 'Código de cliente requerido' });
  }
  if (pais !== 'SV' && pais !== 'GT') {
    return res.status(400).json({ success: false, error: 'INVALID_COUNTRY' });
  }
  if (!supportedSections.includes(section)) {
    return res.status(400).json({ success: false, error: 'INVALID_SECTION' });
  }
  try {
    await assertAgentClientAccess(context, pais, cliente);
  } catch (error) {
    return respondAuthError(res, error);
  }

  const cacheKey = `${pais}_${cliente}`;
  const inFlightKey = `${cacheKey}:${section}`;
  const now = Date.now();
  const cached = sanCache.get(cacheKey);
  const sectionsToCheck = section === 'all'
    ? ['core', 'info', 'anexos', 'servicios', 'pagos', 'equipos']
    : [section];
  if (!forceRefresh && cached) {
    const isFresh = sectionsToCheck.every((cachedSection) => {
      const loadedAt = cached.loadedAt[cachedSection] ?? (
        cached.data.loadedSections ? 0 : cached.timestamp
      );
      return loadedAt > 0 && now - loadedAt < sectionCacheTtlMs(cachedSection);
    });
    if (isFresh) {
      return res.status(200).json({ success: true, data: cached.data });
    }
  }

  if (!forceRefresh && inFlightRequests.has(inFlightKey)) {
    try {
      const data = await inFlightRequests.get(inFlightKey)!;
      return res.status(200).json({ success: true, data });
    } catch {
      // Fall through to retry
    }
  }

  const fetchPromise = (async () => {
    const requested = (name: string) =>
      section === 'all'
      || (section === 'core' && name === 'facturas')
      || section === name;
    const [infoResult, anexosResult, facturasResult, claimsResult, pagosResult, equiposResult] = await Promise.all([
      requested('info') ? fetchSanSubEndpoint('infoClienteSap', cliente, pais, 15000) : Promise.resolve(null),
      requested('anexos') ? fetchSanSubEndpoint('informacionAnexos.html', cliente, pais, 15000) : Promise.resolve(null),
      requested('facturas') ? fetchSanSubEndpoint('tablaFacturaR.html', cliente, pais, 35000) : Promise.resolve(null),
      requested('servicios') ? fetchSanSubEndpoint('tablaServicioR.html', cliente, pais, 15000) : Promise.resolve(null),
      requested('pagos') ? fetchSanSubEndpoint('pagosCliente', cliente, pais, 15000) : Promise.resolve(null),
      requested('equipos') ? fetchSanSubEndpoint('equiposUbicacion', cliente, pais, 25000) : Promise.resolve(null),
    ]);

    const isCoreRequest = section === 'all' || section === 'core';
    if (isCoreRequest && !facturasResult?.ok) {
      throw new Error(facturasResult?.error || 'No se pudo obtener el detalle de facturas de SAN.');
    }
    const sectionResult = section === 'anexos'
      ? anexosResult
      : section === 'servicios'
        ? claimsResult
        : section === 'pagos'
          ? pagosResult
          : section === 'equipos'
            ? equiposResult
            : section === 'info'
              ? infoResult
            : null;
    if (sectionResult && !sectionResult.ok) {
      throw new Error(sectionResult.error);
    }
    const cachedData = sanCache.get(cacheKey)?.data;
    const endpointResults = [
      ['infoClienteSap', infoResult],
      ['informacionAnexos.html', anexosResult],
      ['tablaFacturaR.html', facturasResult],
      ['tablaServicioR.html', claimsResult],
      ['pagosCliente', pagosResult],
      ['equiposUbicacion', equiposResult],
    ] as const;
    const endpointWarnings = endpointResults
      .flatMap(([, result]) => result && !result.ok ? [result.error] : []);
    const infoRaw = infoResult?.ok ? infoResult.data : null;
    const anexosRaw = anexosResult?.ok ? anexosResult.data : null;
    const facturasRaw = facturasResult?.ok ? facturasResult.data : null;
    const claimsRaw = claimsResult?.ok ? claimsResult.data : null;
    const pagosRaw = pagosResult?.ok ? pagosResult.data : null;
    const equiposRaw = equiposResult?.ok ? equiposResult.data : null;

    const clientInfo = infoResult
      ? Array.isArray(infoRaw) && infoRaw.length > 0 ? infoRaw[0] : null
      : section === 'core' ? null : cachedData?.clientInfo || null;
    const anexosData = anexosResult
      ? Array.isArray(anexosRaw) && anexosRaw.length > 0 ? anexosRaw[0] : null
      : cachedData?.anexosData || null;
    const invoiceDataAvailable = facturasResult
      ? Array.isArray(facturasRaw)
      : cachedData?.invoiceDataAvailable === true;
    if (isCoreRequest && !invoiceDataAvailable) {
      throw new Error('SAN respondió, pero el detalle de facturas no tiene el formato esperado.');
    }
    const invoices: any[] = facturasResult
      ? invoiceDataAvailable ? facturasRaw : []
      : cachedData?.invoices || [];
    const claims: any[] = claimsResult
      ? Array.isArray(claimsRaw) ? claimsRaw : []
      : cachedData?.claims || [];
    const payments: any[] = pagosResult
      ? Array.isArray(pagosRaw) ? pagosRaw : []
      : cachedData?.payments || [];
    const equipment: any[] = equiposResult
      ? Array.isArray(equiposRaw) ? equiposRaw : []
      : cachedData?.equipment || [];

    // Calculate invoice totals
    let totalEmitidasMonto = 0;
    let pagadasCount = 0;
    let pagadasMonto = 0;
    let pendientesCount = 0;
    let pendientesMonto = 0;
    let totalEmitidasCount = 0;

    let invoiceBalancesComplete: boolean = isCoreRequest
      ? invoiceDataAvailable
      : cachedData?.invoiceBalancesComplete === true;
    const currentMonthParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/El_Salvador',
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(new Date());
    const currentMonth =
      `${currentMonthParts.find((part) => part.type === 'year')?.value}-` +
      `${currentMonthParts.find((part) => part.type === 'month')?.value}`;

    let mesEmitidasCount = 0;
    let mesEmitidasMonto = 0;
    let mesPagadasCount = 0;
    let mesPagadasMonto = 0;
    let mesPendientesCount = 0;
    let mesPendientesMonto = 0;

    for (const f of isCoreRequest ? invoices : []) {
      const estado = normalizeSanInvoiceStatus(f.estado);
      if (isVoidedSanInvoiceStatus(estado)) continue;

      totalEmitidasCount++;
      const val = parseSanAmount(f.valordoc);
      let saldoPendiente: number | null = null;

      if (val === null) {
        invoiceBalancesComplete = false;
      } else {
        totalEmitidasMonto += val;
      }

      if (estado === 'PAGADO' || estado === 'PAGADA' || estado === 'PAID') {
        saldoPendiente = 0;
        pagadasCount++;
        pagadasMonto += val ?? 0;
      } else if (OPEN_INVOICE_STATUS_PREFIXES.some((prefix) => estado.startsWith(prefix)) && val !== null) {
        saldoPendiente = val;
      } else if (estado.includes('PARCIAL') && val !== null) {
        const pagado = parseSanAmount(f.pago);
        if (pagado === null) {
          invoiceBalancesComplete = false;
        } else {
          const remaining = Math.max(0, val - pagado);
          saldoPendiente = Math.round(remaining * 100) <= 1 ? 0 : remaining;
          if (saldoPendiente <= 0.01) {
            pagadasCount++;
            pagadasMonto += val;
          }
        }
      } else {
        // Unlisted SAN status: use the invoice's own amount and payment.
        const pagado = parseSanAmount(f.pago);
        if (val === null || pagado === null) {
          invoiceBalancesComplete = false;
        } else {
          const remaining = Math.max(0, val - pagado);
          saldoPendiente = Math.round(remaining * 100) <= 1 ? 0 : remaining;
          if (saldoPendiente <= 0.01) {
            pagadasCount++;
            pagadasMonto += val;
          }
        }
      }

      if (saldoPendiente !== null && saldoPendiente > 0.01) {
        pendientesCount++;
        pendientesMonto += saldoPendiente;
      }

      const emision = (f.fechaEmision || '').slice(0, 7);
      if (emision === currentMonth) {
        mesEmitidasCount++;
        mesEmitidasMonto += val ?? 0;
        if (saldoPendiente !== null && saldoPendiente <= 0.01) {
          mesPagadasCount++;
          mesPagadasMonto += val ?? 0;
        } else if (saldoPendiente !== null) {
          mesPendientesCount++;
          mesPendientesMonto += saldoPendiente;
        }
      }
    }

    const computedSummary = {
      totalEmitidasCount,
      totalEmitidasMonto: Math.round(totalEmitidasMonto * 100) / 100,
      pagadasCount,
      pagadasMonto: Math.round(pagadasMonto * 100) / 100,
      pendientesCount,
      pendientesMonto: Math.round(pendientesMonto * 100) / 100,
      mesEmitidasCount,
      mesEmitidasMonto: Math.round(mesEmitidasMonto * 100) / 100,
      mesPagadasCount,
      mesPagadasMonto: Math.round(mesPagadasMonto * 100) / 100,
      mesPendientesCount,
      mesPendientesMonto: Math.round(mesPendientesMonto * 100) / 100,
      claimsCount: claimsResult
        ? claims.length
        : cachedData?.summary?.claimsCount || 0,
    };
    const summary = isCoreRequest
      ? computedSummary
      : {
          ...(cachedData?.summary || computedSummary),
          ...(claimsResult ? { claimsCount: claims.length } : {}),
        };
    const completedSections = section === 'all'
      ? ['core', 'info', 'anexos', 'servicios', 'pagos', 'equipos']
      : [section];
    const completedAt = Date.now();
    const loadedAt = {
      ...(sanCache.get(cacheKey)?.loadedAt || {}),
      ...Object.fromEntries(completedSections.map((loadedSection) => [loadedSection, completedAt])),
    };
    const loadedSections = new Set(
      Object.entries(loadedAt)
        .filter(([loadedSection, loadedTimestamp]) => completedAt - loadedTimestamp < sectionCacheTtlMs(loadedSection))
        .map(([loadedSection]) => loadedSection),
    );
    if (section === 'core') loadedSections.delete('info');
    const result = {
      ...cachedData,
      clientCode: cliente,
      clientName: clientInfo?.CardName || cachedData?.clientName || cliente,
      country: pais,
      clientInfo,
      anexosData,
      invoices,
      invoiceDataAvailable,
      invoiceBalancesComplete,
      claims,
      payments,
      equipment,
      endpointWarnings: [...new Set([...(cachedData?.endpointWarnings || []), ...endpointWarnings])],
      loadedSections: [...loadedSections],
      summary,
    };

    sanCache.set(cacheKey, { timestamp: completedAt, data: result, loadedAt });
    pruneSanCache(completedAt);
    return result;
  })();

  inFlightRequests.set(inFlightKey, fetchPromise);

  try {
    const data = await fetchPromise;
    if (inFlightRequests.get(inFlightKey) === fetchPromise) inFlightRequests.delete(inFlightKey);
    return res.status(200).json({ success: true, data });
  } catch (error: any) {
    if (inFlightRequests.get(inFlightKey) === fetchPromise) inFlightRequests.delete(inFlightKey);
    return res.status(502).json({ success: false, error: error.message || 'Error al conectar con SAN.' });
  }
}
