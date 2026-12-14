import {
  ApiAuthError,
  assertAgentClientAccess,
  assertAgentCountryAccess,
  authenticateAgentRequest,
  getAssignedClientCodes,
  getAssignedClientCodesForAgent,
  respondAuthError,
  supabaseRestRequest,
} from '../supabaseAuth.js';
import { closeOpenEscalationsForClient } from '../escalationResolution.js';
import {
  verifySanClientMonthPaid,
  scanAssignedPortfolioBalances,
  verifyDuePromisesForClients,
} from '../paymentReconciliation.js';
import {
  filterAgendaCodesByPositiveMora,
  getAgendaRefreshPlan,
} from '../agendaEligibility.js';
import {
  REMOVED_FROM_AGENT_LISTS_REASONS,
  getGeneralPortfolioManagementBlockReason,
} from '../../src/utils/managementEligibility.js';

const AGENDA_REFRESH_WAIT_MS = 2500;
const FORCE_AGENDA_REFRESH_WAIT_MS = 12000;
const DUE_PROMISE_VERIFY_WAIT_MS = 2500;
const ADMIN_AGENT_IDS_CACHE_TTL_MS = 5 * 60 * 1000;
const SUPABASE_CHUNK_CONCURRENCY = 6;
const agendaRefreshScans = new Map<string, ReturnType<typeof scanAssignedPortfolioBalances>>();
const duePromiseVerificationScans = new Map<string, ReturnType<typeof verifyDuePromisesForClients>>();
let adminAgentIdsCache: { ids: Set<string>; expiresAt: number } | null = null;

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.min(Math.max(1, concurrency), items.length);
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const current = items[cursor];
      cursor += 1;
      await worker(current);
    }
  });
  await Promise.all(workers);
}

function queryValue(value: unknown): string {
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

function parseBody(body: unknown): Record<string, unknown> | null {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function elSalvadorDateKey(value: unknown): string {
  const date = new Date(String(value || ''));
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function elSalvadorMonthKey(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return year && month ? `${year}-${month}` : '';
}

function chunkCodes(codes: Iterable<string>, size = 100): string[][] {
  const values = [...codes];
  const chunks: string[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function loadAgendaRefreshRows(
  country: 'SV' | 'GT',
  month: string,
  assignedCodes: Set<string>,
) {
  const monthlyRows: Array<Record<string, unknown>> = [];
  const clientRows: Array<Record<string, unknown>> = [];
  const chunks = chunkCodes(assignedCodes, 100);
  await runWithConcurrency(chunks, SUPABASE_CHUNK_CONCURRENCY, async (chunk) => {
    const codeList = chunk.join(',');
    const monthlyParams = new URLSearchParams({
      select: 'codigo_cliente,updated_at,facturas_mes_verificado_en',
      pais: `eq.${country}`,
      mes_periodo: `eq.${month}`,
      codigo_cliente: `in.(${codeList})`,
      limit: '1000',
    });
    const clientParams = new URLSearchParams({
      select: 'codigo,updated_at',
      pais: `eq.${country}`,
      codigo: `in.(${codeList})`,
      limit: '1000',
    });
    const [monthlyResponse, clientResponse] = await Promise.all([
      supabaseRestRequest(`estado_cartera_mensual?${monthlyParams.toString()}`),
      supabaseRestRequest(`clientes?${clientParams.toString()}`),
    ]);
    if (!Array.isArray(monthlyResponse.body) || !Array.isArray(clientResponse.body)) {
      throw new Error('AGENDA_REFRESH_STATUS_INVALID');
    }
    monthlyRows.push(...monthlyResponse.body);
    clientRows.push(...clientResponse.body);
  });
  return { monthlyRows, clientRows };
}

async function loadAdminAgentIds(): Promise<Set<string>> {
  const now = Date.now();
  if (adminAgentIdsCache && adminAgentIdsCache.expiresAt > now) {
    return adminAgentIdsCache.ids;
  }
  try {
    const params = new URLSearchParams({
      select: 'id',
      rol: 'eq.admin',
      limit: '200',
    });
    const { body } = await supabaseRestRequest(`agentes?${params.toString()}`);
    if (!Array.isArray(body)) return new Set();
    const ids = new Set(
      body
        .map((row: Record<string, unknown>) => String(row.id || '').trim())
        .filter(Boolean),
    );
    adminAgentIdsCache = { ids, expiresAt: now + ADMIN_AGENT_IDS_CACHE_TTL_MS };
    return ids;
  } catch {
    return new Set();
  }
}

function isAdminManagementRow(
  row: Record<string, unknown>,
  adminAgentIds: Set<string>,
): boolean {
  const values = row.valores_dinamicos && typeof row.valores_dinamicos === 'object'
    ? row.valores_dinamicos as Record<string, unknown>
    : {};
  if (String(values.source || '').trim().toLowerCase() === 'escalado') return true;
  const rowAgentId = String(row.agente_id || '').trim();
  return Boolean(rowAgentId && adminAgentIds.has(rowAgentId));
}

async function loadManagedSummaries(
  country: 'SV' | 'GT',
  month: string,
  assignedCodes: Set<string>,
  agentId: string,
  includeAssignedClientHistory = false,
  adminAgentIds: Set<string> = new Set(),
): Promise<{
  summaries: Array<Record<string, unknown>>;
  clientRows: Array<{ id: string; codigo: string; nombre?: string }>;
  previousMonthPaidCodes: string[];
}> {
  if (!month) {
    return { summaries: [], clientRows: [], previousMonthPaidCodes: [] };
  }
  const clientRows: Array<{ id: string; codigo: string; nombre?: string }> = [];
  await runWithConcurrency(chunkCodes(assignedCodes, 100), SUPABASE_CHUNK_CONCURRENCY, async (chunk) => {
    const params = new URLSearchParams({
      select: 'id,codigo,nombre',
      pais: `eq.${country}`,
      codigo: `in.(${chunk.join(',')})`,
      limit: '1000',
    });
    const { body } = await supabaseRestRequest(`clientes?${params.toString()}`);
    if (!Array.isArray(body)) throw new Error('MANAGED_CLIENT_LOOKUP_FAILED');
    clientRows.push(...body);
  });

  const assignedCodeById = new Map(
    clientRows.map((row) => [String(row.id), String(row.codigo).trim().toUpperCase()]),
  );
  const assignedClientIds = [...assignedCodeById.keys()];
  const summaries: Array<Record<string, unknown>> = [];
  const previousMonthPaidCodes = new Set<string>();
  const managedRows: Array<Record<string, unknown>> = [];
  const nextMonth = (() => {
    const [year, monthNumber] = month.split('-').map(Number);
    const nextYear = monthNumber === 12 ? year + 1 : year;
    const nextNumber = monthNumber === 12 ? 1 : monthNumber + 1;
    return `${nextYear}-${String(nextNumber).padStart(2, '0')}-01`;
  })();
  const previousMonth = (() => {
    const [year, monthNumber] = month.split('-').map(Number);
    const previousYear = monthNumber === 1 ? year - 1 : year;
    const previousNumber = monthNumber === 1 ? 12 : monthNumber - 1;
    return `${previousYear}-${String(previousNumber).padStart(2, '0')}`;
  })();
  const monthStartUtc = new Date(`${month}-01T00:00:00-06:00`).toISOString();
  const nextMonthStartUtc = new Date(`${nextMonth}T00:00:00-06:00`).toISOString();

  const managementRowIds = new Set<string>();
  const addManagementRows = (rows: Record<string, unknown>[]) => {
    rows.forEach((row) => {
      const id = String(row.id || '');
      if (!id || managementRowIds.has(id)) return;
      managementRowIds.add(id);
      managedRows.push(row);
    });
  };
  const addManagementDateFilters = (params: URLSearchParams) => {
    params.set(
      'or',
      `(valores_dinamicos->>periodMonth.eq.${month},and(valores_dinamicos->>scheduledForDate.gte.${month}-01,valores_dinamicos->>scheduledForDate.lt.${nextMonth}),and(created_at.gte.${monthStartUtc},created_at.lt.${nextMonthStartUtc}),and(valores_dinamicos->>estado.eq.Reprogramado,valores_dinamicos->>rescheduleDate.gte.${month}-01,valores_dinamicos->>rescheduleDate.lt.${nextMonth}),and(valores_dinamicos->>paymentOutcome.eq.payment_received,valores_dinamicos->>periodMonth.eq.${previousMonth}))`,
    );
  };
  const managementFields = 'id,cliente_id,agente_id,tipo_gestion,contacto_exitoso,acuerdo,duracion_llamada_segundos,fecha_limite_pago,monto_comprometido,observaciones,validacion_exitosa,created_at,valores_dinamicos';

  const loadAgentOwnRows = async () => {
    for (let offset = 0; ; offset += 1000) {
      const params = new URLSearchParams({
        select: managementFields,
        agente_id: `eq.${agentId}`,
        order: 'created_at.desc,id.desc',
        limit: '1000',
        offset: String(offset),
      });
      addManagementDateFilters(params);

      const { body } = await supabaseRestRequest(`bitacora_gestiones?${params.toString()}`);
      if (!Array.isArray(body)) throw new Error('MANAGED_RECORD_LOOKUP_FAILED');
      addManagementRows(body);
      if (body.length < 1000) break;
    }
  };

  const loadAssignedHistoryRows = async () => {
    if (!includeAssignedClientHistory) return;
    await runWithConcurrency(chunkCodes(assignedClientIds, 100), SUPABASE_CHUNK_CONCURRENCY, async (ids) => {
      for (let offset = 0; ; offset += 1000) {
        const params = new URLSearchParams({
          select: managementFields,
          cliente_id: `in.(${ids.join(',')})`,
          order: 'created_at.desc,id.desc',
          limit: '1000',
          offset: String(offset),
        });
        addManagementDateFilters(params);

        const { body } = await supabaseRestRequest(`bitacora_gestiones?${params.toString()}`);
        if (!Array.isArray(body)) throw new Error('MANAGED_RECORD_LOOKUP_FAILED');
        addManagementRows(
          body.filter((row: Record<string, unknown>) => !isAdminManagementRow(row, adminAgentIds)),
        );
        if (body.length < 1000) break;
      }
    });
  };

  await Promise.all([loadAgentOwnRows(), loadAssignedHistoryRows()]);

  const historicalClientIds = [...new Set(
    managedRows
      .map((row) => String(row.cliente_id || ''))
      .filter((id) => Boolean(id) && !assignedCodeById.has(id)),
  )];
  const historicalClientRows: Array<{ id: string; codigo: string; nombre?: string }> = [];
  await runWithConcurrency(chunkCodes(historicalClientIds, 100), SUPABASE_CHUNK_CONCURRENCY, async (chunk) => {
    const params = new URLSearchParams({
      select: 'id,codigo,nombre',
      id: `in.(${chunk.join(',')})`,
      pais: `eq.${country}`,
      limit: '1000',
    });
    const { body } = await supabaseRestRequest(`clientes?${params.toString()}`);
    if (!Array.isArray(body)) throw new Error('MANAGED_CLIENT_LOOKUP_FAILED');
    historicalClientRows.push(...body);
  });
  const codeById = new Map([
    ...assignedCodeById,
    ...historicalClientRows.map((row) => [
      String(row.id),
      String(row.codigo).trim().toUpperCase(),
    ] as const),
  ]);
  const nameById = new Map([
    ...clientRows.map((row) => [String(row.id), String(row.nombre || '').trim()] as const),
    ...historicalClientRows.map((row) => [String(row.id), String(row.nombre || '').trim()] as const),
  ]);

  for (const row of managedRows) {
    const values = row.valores_dinamicos && typeof row.valores_dinamicos === 'object'
      ? row.valores_dinamicos as Record<string, unknown>
      : {};
    const agreement = String(row.acuerdo || '');
    const status = String(values.estado || '');
    const isPayment = values.paymentOutcome === 'payment_received'
      && Boolean(values.paymentDate && values.paymentEvidencePath);
    const isPromise = (agreement === 'Promesa de Pago' || agreement === 'Negociación de Cuotas')
      && Boolean(row.fecha_limite_pago);

    const clientCode = codeById.get(String(row.cliente_id || ''));
    if (!clientCode) continue;
    // Older saved records may have scheduledForDate but no periodMonth.
    // Use the scheduled date as the authoritative operational month, then
    // fall back to periodMonth and finally the real creation date.
    const scheduledForDate = String(values.scheduledForDate || '').slice(0, 10);
    const recordMonth = scheduledForDate.slice(0, 7)
      || String(values.periodMonth || '').slice(0, 7)
      || elSalvadorDateKey(row.created_at).slice(0, 7);
    const rescheduleDate = String(values.rescheduleDate || values.scheduledDate || '').slice(0, 10);
    const rescheduledForSelectedMonth = status === 'Reprogramado'
      && rescheduleDate.slice(0, 7) === month;
    const paidInPreviousMonth = isPayment
      && String(values.periodMonth || '').slice(0, 7) === previousMonth;
    if (recordMonth !== month && !rescheduledForSelectedMonth && !paidInPreviousMonth) continue;
    const createdAt = String(row.created_at || '');
    const createdDate = new Date(createdAt);
    const optionalNumber = (value: unknown): number | undefined => {
      if (value === undefined || value === null || value === '') return undefined;
      const number = Number(value);
      return Number.isFinite(number) ? number : undefined;
    };
    const pbxCall = values.pbxCall && typeof values.pbxCall === 'object'
      ? values.pbxCall as Record<string, unknown>
      : {};
    summaries.push({
      id: String(row.id || ''),
      clientCode,
      clientName: nameById.get(String(row.cliente_id || '')) || clientCode,
      country,
      agreement,
      outcome: isPayment ? 'payment_received' : isPromise ? 'promise' : 'contact',
      status: status || (isPayment ? 'Resuelto' : 'Contactado'),
      scheduledForDate: scheduledForDate || elSalvadorDateKey(row.created_at),
      createdAt,
      agentId: String(row.agente_id || ''),
      time: Number.isNaN(createdDate.getTime())
        ? ''
        : new Intl.DateTimeFormat('es-SV', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            timeZone: 'America/El_Salvador',
          }).format(createdDate),
      channel: String(row.tipo_gestion || ''),
      contactSuccess: String(row.contacto_exitoso || ''),
      durationSeconds: optionalNumber(row.duracion_llamada_segundos)
        ?? optionalNumber(pbxCall.durationSeconds),
      committedAmount: optionalNumber(row.monto_comprometido),
      deadlineDate: row.fecha_limite_pago ? String(row.fecha_limite_pago) : undefined,
      promiseTime: String(values.promiseTime || '') || undefined,
      contactName: String(values.contactName || '') || undefined,
      contactPhone: String(values.contactPhone || '') || undefined,
      contactEmail: String(values.contactEmail || '') || undefined,
      observations: String(row.observaciones || ''),
      aiVerdict: row.validacion_exitosa === true ? 'Válida' : 'Inválida',
      aiScore: optionalNumber(values.aiScore),
      totalDebt: optionalNumber(values.totalDebt),
      callRoundLabel: String(values.callRoundLabel || ''),
      dynamicValues: values,
    });
  }

  await runWithConcurrency(chunkCodes(assignedClientIds, 100), SUPABASE_CHUNK_CONCURRENCY, async (ids) => {
    for (let offset = 0; ; offset += 1000) {
      const params = new URLSearchParams({
        select: 'cliente_id,acuerdo,validacion_exitosa,valores_dinamicos',
        cliente_id: `in.(${ids.join(',')})`,
        'valores_dinamicos->>periodMonth': `eq.${previousMonth}`,
        validacion_exitosa: 'eq.true',
        order: 'created_at.desc',
        limit: '1000',
        offset: String(offset),
      });
      const { body } = await supabaseRestRequest(`bitacora_gestiones?${params.toString()}`);
      if (!Array.isArray(body)) throw new Error('PREVIOUS_MONTH_PAYMENT_LOOKUP_FAILED');
      for (const row of body) {
        const values = row.valores_dinamicos && typeof row.valores_dinamicos === 'object'
          ? row.valores_dinamicos as Record<string, unknown>
          : {};
        const isPayment = String(row.acuerdo || '').toLowerCase().includes('pago realizado')
          || values.paymentOutcome === 'payment_received';
        const clientCode = codeById.get(String(row.cliente_id || ''));
        if (isPayment && clientCode) previousMonthPaidCodes.add(clientCode);
      }
      if (body.length < 1000) break;
    }
  });

  return { summaries, clientRows, previousMonthPaidCodes: [...previousMonthPaidCodes] };
}

async function loadGeneralPortfolioManagementBlocks(
  clientRows: Array<{ id: string; codigo: string }>,
  todayKey: string,
  adminAgentIds: Set<string> = new Set(),
): Promise<Array<{ clientCode: string; reason: string }>> {
  const codeById = new Map(clientRows.map((row) => [String(row.id), String(row.codigo).trim().toUpperCase()]));
  const clientIds = [...codeById.keys()];
  const recordsByCode = new Map<string, Array<{
    timestamp: string;
    agreement: string;
    contactSuccess: string;
    deadlineDate: string;
    committedAmount: number;
    validationPassed: boolean;
    status: string;
    dynamicValues: Record<string, unknown>;
  }>>();

  await runWithConcurrency(chunkCodes(clientIds, 100), SUPABASE_CHUNK_CONCURRENCY, async (ids) => {
    for (let offset = 0; ; offset += 1000) {
      const params = new URLSearchParams({
        select: 'cliente_id,agente_id,acuerdo,contacto_exitoso,fecha_limite_pago,monto_comprometido,validacion_exitosa,created_at,valores_dinamicos',
        cliente_id: `in.(${ids.join(',')})`,
        order: 'created_at.desc',
        limit: '1000',
        offset: String(offset),
      });
      const { body } = await supabaseRestRequest(`bitacora_gestiones?${params.toString()}`);
      if (!Array.isArray(body)) throw new Error('GENERAL_PORTFOLIO_BLOCK_LOOKUP_FAILED');
      for (const row of body) {
        if (isAdminManagementRow(row as Record<string, unknown>, adminAgentIds)) continue;
        const clientCode = codeById.get(String(row.cliente_id || ''));
        if (!clientCode) continue;
        const values = row.valores_dinamicos && typeof row.valores_dinamicos === 'object'
          ? row.valores_dinamicos as Record<string, unknown>
          : {};
        const records = recordsByCode.get(clientCode) || [];
        records.push({
          timestamp: String(row.created_at || ''),
          agreement: String(row.acuerdo || ''),
          contactSuccess: String(row.contacto_exitoso || ''),
          deadlineDate: String(row.fecha_limite_pago || ''),
          committedAmount: Number(row.monto_comprometido) || 0,
          validationPassed: row.validacion_exitosa === true,
          status: String(values.estado || ''),
          dynamicValues: values,
        });
        recordsByCode.set(clientCode, records);
      }
      if (body.length < 1000) break;
    }
  });

  return [...recordsByCode].flatMap(([clientCode, records]) => {
    const reason = getGeneralPortfolioManagementBlockReason(records, todayKey);
    return reason ? [{ clientCode, reason }] : [];
  });
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  const method = String(req.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const context = await authenticateAgentRequest(req);
    const body = method === 'POST' ? parseBody(req.body) : {};
    if (method === 'POST' && !body) {
      return res.status(400).json({ success: false, error: 'INVALID_JSON' });
    }
    const requestedCountry = queryValue(method === 'POST' ? body?.pais : req.query?.pais).toUpperCase();
    const country = (requestedCountry || context.agent.pais) as 'SV' | 'GT';
    const month = queryValue(method === 'POST' ? body?.mes : req.query?.mes);

    if (country !== 'SV' && country !== 'GT') {
      return res.status(400).json({ success: false, error: 'INVALID_COUNTRY' });
    }
    assertAgentCountryAccess(context, country);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ success: false, error: 'INVALID_MONTH' });
    }

    if (method === 'POST') {
      const clientCode = queryValue(body?.codigo_cliente).trim();
      if (!clientCode || !month) {
        return res.status(400).json({ success: false, error: 'CLIENT_AND_MONTH_REQUIRED' });
      }
      await assertAgentClientAccess(context, country, clientCode);

      const { body: clientRows } = await supabaseRestRequest(
        `clientes?select=id&codigo=eq.${encodeURIComponent(clientCode)}&pais=eq.${country}&limit=1`,
      );
      if (!Array.isArray(clientRows) || clientRows.length === 0) {
        return res.status(404).json({ success: false, error: 'CLIENT_NOT_FOUND' });
      }
      const sanVerification = await verifySanClientMonthPaid(country, clientCode, month);
      if (!sanVerification.verified) {
        return res.status(409).json({ success: false, error: 'CLIENT_HAS_UNPAID_OR_UNVERIFIED_INVOICES' });
      }

      const verifiedAt = new Date().toISOString();
      await supabaseRestRequest(
        'estado_cartera_mensual?on_conflict=pais,codigo_cliente,mes_periodo',
        {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({
            pais: country,
            codigo_cliente: clientCode,
            mes_periodo: month,
            estado: 'Resuelto',
            monto_recuperado: sanVerification.amount,
            verificado_en: verifiedAt,
            updated_at: verifiedAt,
          }),
        },
      );
      await closeOpenEscalationsForClient(String(clientRows[0].id));
      return res.status(200).json({
        success: true,
        recovered: true,
        pais: country,
        codigo_cliente: clientCode,
        mes: month,
      });
    }

    const syncWarnings: string[] = [];
    const states: Array<Record<string, unknown>> = [];
    let managed: Array<Record<string, unknown>> = [];
    let managedClientRows: Array<{ id: string; codigo: string; nombre?: string }> = [];
    let previousMonthPaidCodes: string[] = [];
    let generalPortfolioManagementBlocks: Array<{ clientCode: string; reason: string }> = [];
    let generalPortfolioManagementBlocksVerified = false;
    let assignedCodesForStates: Set<string> | undefined;
    let agendaRefreshSummary: Record<string, number> | undefined;
    const inspectedAgentId = queryValue(req.query?.agente_id).trim();
    if (inspectedAgentId && context.agent.rol !== 'admin') {
      throw new ApiAuthError('Se requiere un perfil de administrador activo.', 403, 'ADMIN_REQUIRED');
    }
    if (inspectedAgentId) {
      assignedCodesForStates = await getAssignedClientCodesForAgent(context, inspectedAgentId);
    } else if (context.agent.rol !== 'admin') {
      try {
        const assignedCodes = await getAssignedClientCodes(context);
        assignedCodesForStates = assignedCodes;
        if (assignedCodes.size === 0) syncWarnings.push('MANAGED:NO_ASSIGNED_CLIENTS');
      } catch (error) {
        syncWarnings.push(
          `MANAGED:${error instanceof ApiAuthError ? error.code : 'SYNC_FAILED'}`,
        );
      }
    }

    if (
      assignedCodesForStates
      && month >= elSalvadorMonthKey()
      && assignedCodesForStates.size > 0
      && (context.agent.rol !== 'admin' || inspectedAgentId)
    ) {
      try {
        const now = new Date();
        const verifiedAfter = new Date(now.getTime() - 36 * 60 * 60 * 1000).toISOString();
        const retryAfter = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
        const { monthlyRows, clientRows } = await loadAgendaRefreshRows(
          country,
          elSalvadorMonthKey(now),
          assignedCodesForStates,
        );
        const refreshPlan = getAgendaRefreshPlan(
          assignedCodesForStates,
          monthlyRows,
          clientRows,
          verifiedAfter,
          retryAfter,
        );
        const forceAgendaRefresh = queryValue(req.query?.refreshAgenda) === '1';
        if (refreshPlan.recentlyAttemptedCodes.length > 0 && !forceAgendaRefresh) {
          syncWarnings.push('AGENDA_SYNC:RECENT_FAILURE');
        }
        const codesToRefresh = forceAgendaRefresh
          ? [...refreshPlan.codesToRefresh, ...refreshPlan.recentlyAttemptedCodes]
          : refreshPlan.codesToRefresh;
        if (codesToRefresh.length > 0) {
          const refreshKey = `${country}:${inspectedAgentId || context.agent.id}`;
          let scan = agendaRefreshScans.get(refreshKey);
          if (!scan) {
            scan = scanAssignedPortfolioBalances(country, new Set(codesToRefresh))
              .finally(() => agendaRefreshScans.delete(refreshKey));
            agendaRefreshScans.set(refreshKey, scan);
          }
          // A full portfolio scan against SAN can take minutes; answer quickly with what is
          // already verified and let the scan keep saving results in the background.
          const waitBudgetMs = forceAgendaRefresh ? FORCE_AGENDA_REFRESH_WAIT_MS : AGENDA_REFRESH_WAIT_MS;
          const refreshResult = await Promise.race([
            scan,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), waitBudgetMs)),
          ]);
          if (!refreshResult) {
            syncWarnings.push('AGENDA_SYNC:IN_PROGRESS');
            agendaRefreshSummary = {
              attempted: codesToRefresh.length,
              checked: 0,
              unavailable: 0,
              moraUpdated: 0,
            };
          } else {
            agendaRefreshSummary = {
              attempted: codesToRefresh.length,
              checked: refreshResult.checked,
              unavailable: refreshResult.unavailable,
              moraUpdated: refreshResult.moraUpdated,
            };
            if (
              refreshResult.unavailable > 0
              || refreshResult.moraUpdated < codesToRefresh.length
            ) {
              syncWarnings.push('AGENDA_SYNC:INCOMPLETE');
            }
          }
        }
      } catch {
        syncWarnings.push('AGENDA_SYNC:REFRESH_FAILED');
      }
    }

    const managedAgentId = inspectedAgentId
      || (context.agent.rol !== 'admin' ? context.agent.id : '');
    const adminAgentIds = managedAgentId ? await loadAdminAgentIds() : new Set<string>();
    if (managedAgentId && assignedCodesForStates) {
      try {
        const managedResult = await loadManagedSummaries(
          country,
          month,
          assignedCodesForStates,
          managedAgentId,
          context.agent.rol !== 'admin' && !inspectedAgentId,
          adminAgentIds,
        );
        managed = managedResult.summaries;
        managedClientRows = managedResult.clientRows;
        previousMonthPaidCodes = managedResult.previousMonthPaidCodes;

        if (month === elSalvadorMonthKey() && managed.length > 0) {
          const todayKey = elSalvadorDateKey(new Date());
          const latestPromiseByCode = new Map<string, { deadlineDate: string; status: string; createdAt: number }>();
          managed.forEach((summary) => {
            const agreement = String(summary.agreement || '').toLocaleLowerCase();
            if (!agreement.includes('promesa') && !agreement.includes('negociación')) return;
            const dynValues = (summary.dynamicValues || {}) as Record<string, unknown>;
            const deadlineDate = String(summary.deadlineDate || dynValues.deadlineDate || '').slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(deadlineDate)) return;
            const code = String(summary.clientCode || '').trim().toUpperCase();
            if (!code) return;
            const createdAt = Date.parse(String(summary.createdAt || '')) || 0;
            const existing = latestPromiseByCode.get(code);
            if (!existing || createdAt >= existing.createdAt) {
              latestPromiseByCode.set(code, {
                deadlineDate,
                status: String(dynValues.promiseVerificationStatus || ''),
                createdAt,
              });
            }
          });
          const dueUnverifiedPromiseCodes = [...latestPromiseByCode.entries()]
            .filter(([, info]) =>
              info.deadlineDate < todayKey
              && info.status !== 'paid'
              && info.status !== 'unpaid'
            )
            .map(([code]) => code);
          if (dueUnverifiedPromiseCodes.length > 0) {
            try {
              const verifyKey = `${country}:${managedAgentId}`;
              let scan = duePromiseVerificationScans.get(verifyKey);
              if (!scan) {
                scan = verifyDuePromisesForClients(country, dueUnverifiedPromiseCodes, todayKey)
                  .finally(() => duePromiseVerificationScans.delete(verifyKey));
                duePromiseVerificationScans.set(verifyKey, scan);
              }
              const verificationResult = await Promise.race([
                scan,
                new Promise<null>((resolve) => setTimeout(() => resolve(null), DUE_PROMISE_VERIFY_WAIT_MS)),
              ]);
              if (verificationResult && verificationResult.checked > 0) {
                const refreshedManaged = await loadManagedSummaries(
                  country,
                  month,
                  assignedCodesForStates,
                  managedAgentId,
                  context.agent.rol !== 'admin' && !inspectedAgentId,
                  adminAgentIds,
                );
                managed = refreshedManaged.summaries;
                managedClientRows = refreshedManaged.clientRows;
                previousMonthPaidCodes = refreshedManaged.previousMonthPaidCodes;
              }
            } catch {
              // Keep serving already-loaded summaries if SAN is temporarily unavailable.
            }
          }
        }
      } catch (error) {
        syncWarnings.push(
          `MANAGED:${error instanceof ApiAuthError ? error.code : 'SYNC_FAILED'}`,
        );
      }
    }
    const loadBlocksTask = async () => {
      if (
        !assignedCodesForStates
        || assignedCodesForStates.size === 0
        || month !== elSalvadorMonthKey()
      ) {
        generalPortfolioManagementBlocksVerified = true;
      } else if (managedAgentId) {
        try {
          if (managedClientRows.length === 0) {
            await runWithConcurrency(chunkCodes(assignedCodesForStates, 100), SUPABASE_CHUNK_CONCURRENCY, async (chunk) => {
              const params = new URLSearchParams({
                select: 'id,codigo',
                pais: `eq.${country}`,
                codigo: `in.(${chunk.join(',')})`,
                limit: '1000',
              });
              const { body } = await supabaseRestRequest(`clientes?${params.toString()}`);
              if (!Array.isArray(body)) throw new Error('GENERAL_PORTFOLIO_CLIENT_LOOKUP_FAILED');
              managedClientRows.push(...body);
            });
          }
          generalPortfolioManagementBlocks = await loadGeneralPortfolioManagementBlocks(
            managedClientRows,
            elSalvadorDateKey(new Date()),
            adminAgentIds,
          );
          generalPortfolioManagementBlocksVerified = true;
        } catch (error) {
          syncWarnings.push(
            `GENERAL_PORTFOLIO_BLOCKS:${error instanceof ApiAuthError ? error.code : 'UNAVAILABLE'}`,
          );
        }
      }
    };

    const loadStatesTask = async () => {
      try {
        const codeScopes = assignedCodesForStates
          ? chunkCodes(assignedCodesForStates)
          : [null];
        await runWithConcurrency(codeScopes, SUPABASE_CHUNK_CONCURRENCY, async (codeScope) => {
          for (let offset = 0; ; offset += 1000) {
            const params = new URLSearchParams({
              select: 'pais,codigo_cliente,mes_periodo,estado,monto_recuperado,verificado_en',
              pais: `eq.${country}`,
              estado: 'eq.Resuelto',
              order: 'mes_periodo.desc,codigo_cliente.asc',
              limit: '1000',
              offset: String(offset),
            });
            if (month) params.set('mes_periodo', `eq.${month}`);
            if (codeScope) params.set('codigo_cliente', `in.(${codeScope.join(',')})`);
            const { body: page } = await supabaseRestRequest(`estado_cartera_mensual?${params.toString()}`);
            if (!Array.isArray(page)) throw new Error('INVALID_MONTHLY_STATE_RESPONSE');
            states.push(...page);
            if (page.length < 1000) break;
          }
        });
      } catch (error) {
        syncWarnings.push(
          `MONTHLY_STATE:${error instanceof ApiAuthError ? error.code : 'UNAVAILABLE'}`,
        );
      }
    };

    let agendaEligibleCodes: string[] = [];
    let agendaEligibleMoraByCode: Record<string, number> = {};
    const priorInvoiceCodes = new Set<string>();
    const historicalPriorInvoiceCodes = new Set<string>();
    let agendaHistoricalEligibleCodes: string[] = [];

    const loadEligibilityTask = async () => {
      if (!month) return;
      try {
        const moraVerifiedAfter = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
        const codeScopes = assignedCodesForStates
          ? chunkCodes(assignedCodesForStates)
          : [null];
        await runWithConcurrency(codeScopes, SUPABASE_CHUNK_CONCURRENCY, async (codeScope) => {
          for (let offset = 0; ; offset += 1000) {
            const params = new URLSearchParams({
              select: 'codigo_cliente,facturas_mes_verificado_en',
              pais: `eq.${country}`,
              mes_periodo: `lt.${month}`,
              tiene_facturas_mes: 'eq.true',
              order: 'codigo_cliente.asc,mes_periodo.desc',
              limit: '1000',
              offset: String(offset),
            });
            if (codeScope) params.set('codigo_cliente', `in.(${codeScope.join(',')})`);
            const { body: page } = await supabaseRestRequest(
              `estado_cartera_mensual?${params.toString()}`,
            );
            if (!Array.isArray(page)) throw new Error('INVALID_AGENDA_ELIGIBILITY_RESPONSE');
            page.forEach((row) => {
              const code = String(row.codigo_cliente || '').trim().toUpperCase();
              if (!code) return;
              historicalPriorInvoiceCodes.add(code);
              const verifiedAt = Date.parse(String(row.facturas_mes_verificado_en || ''));
              if (Number.isFinite(verifiedAt) && verifiedAt >= Date.parse(moraVerifiedAfter)) {
                priorInvoiceCodes.add(code);
              }
            });
            if (page.length < 1000) break;
          }
        });

        const priorInvoiceCodeList = [...historicalPriorInvoiceCodes].filter((code) =>
          !assignedCodesForStates || assignedCodesForStates.has(code)
        );
        const positiveMoraRows: Array<{ codigo?: unknown; dias_mora?: unknown; updated_at?: unknown }> = [];
        await runWithConcurrency(chunkCodes(priorInvoiceCodeList, 100), SUPABASE_CHUNK_CONCURRENCY, async (chunk) => {
          const params = new URLSearchParams({
            select: 'codigo,dias_mora,updated_at',
            pais: `eq.${country}`,
            codigo: `in.(${chunk.join(',')})`,
            dias_mora: 'gt.0',
            order: 'codigo.asc',
            limit: '1000',
          });
          const { body: page } = await supabaseRestRequest(`clientes?${params.toString()}`);
          if (!Array.isArray(page)) throw new Error('INVALID_AGENDA_MORA_RESPONSE');
          positiveMoraRows.push(...page);
        });
        const historicallyPositiveMoraCodes = new Set(
          positiveMoraRows.map((row) => String(row.codigo || '').trim().toUpperCase()).filter(Boolean),
        );
        agendaHistoricalEligibleCodes = [...historicalPriorInvoiceCodes].filter((code) =>
          historicallyPositiveMoraCodes.has(code)
          && (!assignedCodesForStates || assignedCodesForStates.has(code))
        );
        agendaEligibleCodes = filterAgendaCodesByPositiveMora(
          priorInvoiceCodes,
          positiveMoraRows,
          moraVerifiedAfter,
        );
        const eligibleCodes = new Set(agendaEligibleCodes);
        agendaEligibleMoraByCode = Object.fromEntries(
          positiveMoraRows.flatMap((row) => {
            const code = String(row.codigo || '').trim().toUpperCase();
            const daysArrears = Number(row.dias_mora);
            return eligibleCodes.has(code) && Number.isFinite(daysArrears) && daysArrears > 0
              ? [[code, daysArrears]]
              : [];
          }),
        );
      } catch (error) {
        agendaEligibleCodes = [];
        agendaEligibleMoraByCode = {};
        agendaHistoricalEligibleCodes = [];
        syncWarnings.push(
          `AGENDA_ELIGIBILITY:${error instanceof ApiAuthError ? error.code : 'UNAVAILABLE'}`,
        );
      }
    };

    await Promise.all([loadBlocksTask(), loadStatesTask(), loadEligibilityTask()]);

    const currentMonth = elSalvadorMonthKey();
    const freshStates = states.filter((state) => {
      if (String(state.mes_periodo || '') !== currentMonth) return true;
      const verifiedAt = Date.parse(String(state.verificado_en || ''));
      return Number.isFinite(verifiedAt) && Date.now() - verifiedAt <= 36 * 60 * 60 * 1000;
    });
    const visibleStates = assignedCodesForStates
      ? freshStates.filter((state) => assignedCodesForStates.has(String(state.codigo_cliente || '').trim().toUpperCase()))
      : context.agent.rol === 'admin' ? freshStates : [];
    const removedFromListsCodes = new Set(
      generalPortfolioManagementBlocks
        .filter((block) => REMOVED_FROM_AGENT_LISTS_REASONS.has(block.reason))
        .map((block) => block.clientCode),
    );
    const visibleAgendaEligibleCodes = (assignedCodesForStates
      ? agendaEligibleCodes.filter((code) => assignedCodesForStates?.has(code))
      : context.agent.rol === 'admin' ? agendaEligibleCodes : [])
      .filter((code) => !removedFromListsCodes.has(code));
    const visibleAgendaHistoricalEligibleCodes = (assignedCodesForStates
      ? agendaHistoricalEligibleCodes.filter((code) => assignedCodesForStates?.has(code))
      : context.agent.rol === 'admin' ? agendaHistoricalEligibleCodes : [])
      .filter((code) => !removedFromListsCodes.has(code));
    return res.status(200).json({
      success: true,
      states: visibleStates,
      managed,
      previousMonthPaidCodes,
      generalPortfolioManagementBlocks,
      generalPortfolioManagementBlocksVerified,
      removedFromListsCodes: [...removedFromListsCodes].sort(),
      assignedClientCodes: assignedCodesForStates
        ? [...assignedCodesForStates].sort()
        : null,
      agendaEligibleCodes: visibleAgendaEligibleCodes,
      agendaHistoricalEligibleCodes: visibleAgendaHistoricalEligibleCodes,
      agendaEligibleMoraByCode: Object.fromEntries(
        Object.entries(agendaEligibleMoraByCode).filter(([code]) =>
          visibleAgendaEligibleCodes.includes(code)
        ),
      ),
      agendaEligibilityStats: {
        assignedClientCount: assignedCodesForStates?.size ?? null,
        priorInvoiceClientCount: [...priorInvoiceCodes].filter((code) =>
          !assignedCodesForStates || assignedCodesForStates.has(code)
        ).length,
        eligibleClientCount: visibleAgendaEligibleCodes.length,
      },
      ...(agendaRefreshSummary ? { agendaRefreshSummary } : {}),
      syncWarnings: [...new Set(syncWarnings)],
    });
  } catch (error) {
    return respondAuthError(res, error);
  }
}
