type Country = 'SV' | 'GT';
type RawClient = Record<string, unknown>;

import {
  authenticateAgentRequest,
  assertAgentCountryAccess,
  getSapPortfolioAssignmentRows,
  respondAuthError,
  supabaseRestRequest,
} from '../server/supabaseAuth.js';
import { getSapClientCode, isActiveSapCobrosClient } from '../server/sapCobrosPortfolio.js';
import { resolveClientIdentity } from '../shared/clientIdentity.js';
import { selectInactiveFillerClients } from '../server/sapInactivePortfolio.js';
import estadoCarteraMensualHandler from '../server/routes/estadoCarteraMensual.js';
import pagoRealizadoHandler from '../server/routes/pagoRealizado.js';
import corroborarPromesaHandler from '../server/routes/corroborarPromesa.js';
import syncLocalAuditHandler from '../server/routes/syncLocalAudit.js';
import updateManagementHandler from '../server/routes/updateManagement.js';
import saveRescheduleHandler from '../server/routes/saveReschedule.js';
import {
  listPbxCallsHandler,
  pbxAudioHandler,
  pbxSavedManagementAudioTicketHandler,
} from '../server/routes/pbxCalls.js';
import { pbxTranscriptHandler } from '../server/routes/pbxTranscripts.js';
import clientManagementHistoryHandler from '../server/routes/clientManagementHistory.js';
import noContactadosHandler from '../server/routes/noContactados.js';
import paymentEvidenceHandler from '../server/routes/paymentEvidence.js';
import escaladosHandler, { loadOpenEscalatedClientCodes } from '../server/routes/escalados.js';

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = String(value).trim();
  return result || null;
}

function toClient(raw: RawClient, country: Country) {
  const code = getSapClientCode(raw) || '';
  const identity = resolveClientIdentity(
    country,
    code,
    raw.Nombre || raw.nombre || raw.name || raw.Nombre_Cliente || raw.nombre_cliente,
    raw.clasificacion,
  );
  return {
    code,
    name: identity.name || code,
    identityWarning: identity.warning,
    address: text(raw.address || raw.direccion),
    phone1: text(raw.phone1),
    phone2: text(raw.phone2),
    cell: text(raw.celular || raw.cell),
    celular: text(raw.celular || raw.cell),
    department: text(raw.departamento),
    municipality: text(raw.municipio),
    email: text(raw.correo || raw.email || raw.Correo1 || raw.correo1),
    email2: text(raw.correo2 || raw.email2 || raw.Correo2),
    classification: text(raw.clasificacion),
    salesManager: text(raw.gestorcomercial || raw.gestor_comercial),
    managerEmail: text(raw.emailgestor || raw.email_gestor),
    managerCode: text(raw.codigogestor || raw.codigo_gestor),
    country,
  };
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

async function loadSanPortfolioSnapshots(
  country: Country,
  codes: string[],
  month: string,
  context: any,
): Promise<Map<string, {
  daysArrears: number;
  moraRange: string;
  totalDebt: number;
  verifiedAt: string;
}>> {
  const snapshots = new Map<string, {
    daysArrears: number;
    moraRange: string;
    totalDebt: number;
    verifiedAt: string;
  }>();
  const batches: string[][] = [];
  for (let index = 0; index < codes.length; index += 100) {
    batches.push(codes.slice(index, index + 100));
  }
  const concurrency = Math.min(6, batches.length);
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < batches.length) {
      const codeBatch = batches[cursor];
      cursor += 1;
      const codeFilter = `in.(${codeBatch.join(',')})`;
      const [clientsResult, stateResult] = await Promise.all([
        supabaseRestRequest(
          `clientes?${new URLSearchParams({
            select: 'codigo,total_deuda,dias_mora,rango_mora,updated_at',
            pais: `eq.${country}`,
            codigo: codeFilter,
            limit: '1000',
          })}`,
          {},
          context,
        ),
        supabaseRestRequest(
          `estado_cartera_mensual?${new URLSearchParams({
            select: 'codigo_cliente,verificado_en',
            pais: `eq.${country}`,
            mes_periodo: `eq.${month}`,
            codigo_cliente: codeFilter,
            limit: '1000',
          })}`,
          {},
          context,
        ),
      ]);
      if (!Array.isArray(clientsResult.body) || !Array.isArray(stateResult.body)) {
        throw new Error('SAN_PORTFOLIO_SNAPSHOT_INVALID');
      }

      const verifiedAtByCode = new Map<string, string>();
      for (const row of stateResult.body) {
        const code = String(row.codigo_cliente || '').trim().toUpperCase();
        const verifiedAt = String(row.verificado_en || '');
        if (code && verifiedAt) verifiedAtByCode.set(code, verifiedAt);
      }
      for (const row of clientsResult.body) {
        const code = String(row.codigo || '').trim().toUpperCase();
        const verifiedAt = verifiedAtByCode.get(code);
        const daysArrears = Number(row.dias_mora);
        const totalDebt = Number(row.total_deuda);
        if (
          !code
          || !verifiedAt
          || !Number.isFinite(daysArrears)
          || !Number.isFinite(totalDebt)
          || !['0-30', '31-60', '61-90', '91-120', '120+'].includes(String(row.rango_mora))
        ) continue;
        const verifiedTime = Date.parse(verifiedAt);
        const clientUpdatedTime = Date.parse(String(row.updated_at || ''));
        if (
          !Number.isFinite(verifiedTime)
          || !Number.isFinite(clientUpdatedTime)
          || Date.now() - verifiedTime > 36 * 60 * 60 * 1000
          // Later writes (e.g. a gestión) also bump updated_at without touching
          // the SAN balance; only a row older than the SAN check is stale.
          || clientUpdatedTime < verifiedTime - 5 * 60 * 1000
        ) continue;
        snapshots.set(code, {
          daysArrears,
          moraRange: String(row.rango_mora),
          totalDebt,
          verifiedAt,
        });
      }
    }
  });
  await Promise.all(workers);
  return snapshots;
}

function validManagementState(value: unknown): string | undefined {
  const allowed = new Set([
    'Pendiente',
    'No Contactado',
    'Contactado',
    'Reprogramado',
    'Resuelto',
    'Escalado',
  ]);
  const state = String(value || '').trim();
  return allowed.has(state) ? state : undefined;
}

async function loadSharedManagement(
  country: Country,
  assignmentRows: Array<{ pais: string; codigo_cliente: string; agente_id: string }>,
  visibleCodes: Set<string> | null,
  context: any,
) {
  const agentsByCode = new Map<string, Set<string>>();
  for (const row of assignmentRows) {
    if (String(row.pais || '').trim().toUpperCase() !== country) continue;
    const code = String(row.codigo_cliente || '').trim().toUpperCase();
    const agentId = String(row.agente_id || '').trim();
    if (!code || !agentId || (visibleCodes && !visibleCodes.has(code))) continue;
    const assignedAgents = agentsByCode.get(code) || new Set<string>();
    assignedAgents.add(agentId);
    agentsByCode.set(code, assignedAgents);
  }

  const sharedCodes = new Set(
    [...agentsByCode.entries()]
      .filter(([, agentIds]) => agentIds.size > 1)
      .map(([code]) => code),
  );
  const historyByCode = new Map<string, Array<Record<string, unknown>>>();
  if (sharedCodes.size === 0) return { sharedCodes, historyByCode };

  const sharedClientRows: Array<{ id: string; codigo: string }> = [];
  const codeList = [...sharedCodes];
  for (let index = 0; index < codeList.length; index += 100) {
    const params = new URLSearchParams({
      select: 'id,codigo',
      pais: `eq.${country}`,
      codigo: `in.(${codeList.slice(index, index + 100).join(',')})`,
      limit: '1000',
    });
    const { body } = await supabaseRestRequest(`clientes?${params}`, {}, context);
    if (!Array.isArray(body)) throw new Error('SHARED_CLIENTS_INVALID');
    sharedClientRows.push(...body);
  }

  const codeByClientId = new Map<string, string>();
  for (const client of sharedClientRows) {
    const id = String(client.id || '');
    const code = String(client.codigo || '').trim().toUpperCase();
    if (id && code && sharedCodes.has(code)) codeByClientId.set(id, code);
  }

  const clientIds = [...codeByClientId.keys()];
  for (let index = 0; index < clientIds.length; index += 100) {
    const ids = clientIds.slice(index, index + 100);
    for (let offset = 0; ; offset += 1000) {
      const params = new URLSearchParams({
        select: 'id,cliente_id,agente_id,created_at,tipo_gestion,contacto_exitoso,acuerdo,monto_comprometido,fecha_limite_pago,observaciones,valores_dinamicos,validacion_exitosa',
        cliente_id: `in.(${ids.join(',')})`,
        validacion_exitosa: 'eq.true',
        order: 'created_at.desc,id.desc',
        limit: '1000',
        offset: String(offset),
      });
      const { body } = await supabaseRestRequest(`bitacora_gestiones?${params}`, {}, context);
      if (!Array.isArray(body)) throw new Error('SHARED_MANAGEMENT_INVALID');
      for (const row of body) {
        const code = codeByClientId.get(String(row.cliente_id || ''));
        const at = text(row.created_at);
        if (!code || !at) continue;
        const values = row.valores_dinamicos && typeof row.valores_dinamicos === 'object'
          ? row.valores_dinamicos as Record<string, unknown>
          : {};
        if (String(values.source || '').trim().toLowerCase() === 'escalado') continue;
        const state = validManagementState(values.estado)
          || (String(row.contacto_exitoso || '').toLocaleLowerCase() === 'si'
            ? 'Contactado'
            : 'Reprogramado');
        const records = historyByCode.get(code) || [];
        records.push({
          id: String(row.id || `${code}:${at}`),
          at,
          agentId: String(row.agente_id || ''),
          channel: text(row.tipo_gestion) || undefined,
          agreement: text(row.acuerdo) || undefined,
          contactSuccess: text(row.contacto_exitoso) || undefined,
          state,
          scheduledForDate: text(values.scheduledForDate) || undefined,
          dynamicValues: values,
          committedAmount: Number(row.monto_comprometido) || undefined,
          deadlineDate: text(row.fecha_limite_pago) || undefined,
          promiseTime: text(values.promiseTime) || undefined,
          contactName: text(values.contactName) || undefined,
          contactPhone: text(values.contactPhone) || undefined,
          contactEmail: text(values.contactEmail) || undefined,
          observations: text(row.observaciones) || undefined,
        });
        historyByCode.set(code, records);
      }
      if (body.length < 1000) break;
    }
  }

  return { sharedCodes, historyByCode };
}

export default async function handler(req: any, res: any) {
  const action = String(req.query?.action || '');
  if (action === 'historial-cliente') return clientManagementHistoryHandler(req, res);
  if (action === 'estado-contacto') return noContactadosHandler(req, res);
  if (action === 'comprobante-gestion') return paymentEvidenceHandler(req, res);
  if (action === 'estado-mensual') return estadoCarteraMensualHandler(req, res);
  if (action === 'corroborar-promesa') return corroborarPromesaHandler(req, res);
  if (action === 'pago-realizado') return pagoRealizadoHandler(req, res);
  if (action === 'editar-gestion') return updateManagementHandler(req, res);
  if (action === 'guardar-reprogramacion') return saveRescheduleHandler(req, res);
  if (action === 'sync-gestiones') return syncLocalAuditHandler(req, res);
  if (action === 'pbx-calls') return listPbxCallsHandler(req, res);
  if (action === 'pbx-saved-audio') return pbxSavedManagementAudioTicketHandler(req, res);
  if (action === 'pbx-audio') return pbxAudioHandler(req, res);
  if (action === 'pbx-transcript') return pbxTranscriptHandler(req, res);
  if (action === 'escalados') return escaladosHandler(req, res);
  if (action === 'inactivos-relleno') {
    res.setHeader('Cache-Control', 'no-store');
    if (String(req.method || '').toUpperCase() !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
    }
    let fillerContext;
    try {
      fillerContext = await authenticateAgentRequest(req);
    } catch (error) {
      return respondAuthError(res, error);
    }
    const requestedCountry = String(req.query?.pais || fillerContext.agent.pais).toUpperCase();
    if (requestedCountry !== 'SV' && requestedCountry !== 'GT') {
      return res.status(400).json({ success: false, error: 'INVALID_COUNTRY' });
    }
    try {
      assertAgentCountryAccess(fillerContext, requestedCountry);
    } catch (error) {
      return respondAuthError(res, error);
    }
    const needed = Math.max(0, Math.min(40, Number(req.query?.faltantes) || 0));
    const excludeRaw = String(req.query?.excluir || '');
    const escalatedCodes = await loadOpenEscalatedClientCodes(requestedCountry, fillerContext);
    const excludeCodes = [
      ...new Set([
        ...excludeRaw
          .split(',')
          .map((item) => item.trim().toUpperCase())
          .filter(Boolean),
        ...escalatedCodes,
      ]),
    ];
    const requestingAgentId = fillerContext.agent.rol === 'admin'
      ? String(req.query?.agente_id || '').trim() || undefined
      : fillerContext.agent.id;
    try {
      const result = await selectInactiveFillerClients(
        requestedCountry,
        needed,
        excludeCodes,
        requestingAgentId,
      );
      return res.status(200).json({
        success: true,
        pais: requestedCountry,
        count: result.clients.length,
        totalInactive: result.totalInactive,
        cachedPositive: result.cachedPositive,
        scanPending: result.scanPending,
        eligibleOwnerCount: result.eligibleOwnerCount,
        candidateCount: result.candidateCount,
        clients: result.clients,
        blockedOwnerCodes: result.blockedOwnerCodes,
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : 'SAP_INACTIVE_UNAVAILABLE';
      return res.status(200).json({
        success: true,
        pais: requestedCountry,
        count: 0,
        clients: [],
        warning: code,
      });
    }
  }

  res.setHeader('Cache-Control', 'no-store');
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

  const queryCountry = String(req.query?.pais || context.agent.pais).toUpperCase();
  if (queryCountry !== 'SV' && queryCountry !== 'GT') {
    return res.status(400).json({ success: false, error: 'INVALID_COUNTRY' });
  }
  const country = queryCountry as Country;
  try {
    assertAgentCountryAccess(context, country);
  } catch (error) {
    return respondAuthError(res, error);
  }

  try {
    const portfolio = await getSapPortfolioAssignmentRows(country, context);
    const activeSapRows = portfolio.clients.filter(
      (client) => isActiveSapCobrosClient(client) && Boolean(getSapClientCode(client)),
    );
    const sapCodes = new Set(activeSapRows.map(getSapClientCode).filter(Boolean));
    const assignedClientCodes = context.agent.rol === 'admin'
      ? sapCodes
      : new Set(
        portfolio.assignments
          .filter((row) => row.agente_id === context.agent.id)
          .map((row) => row.codigo_cliente),
      );

    const [sharedResult, sanResult] = await Promise.allSettled([
      loadSharedManagement(
        country,
        portfolio.assignments,
        context.agent.rol === 'admin' ? null : assignedClientCodes,
        context,
      ),
      loadSanPortfolioSnapshots(
        country,
        [...assignedClientCodes],
        elSalvadorMonthKey(),
        context,
      ),
    ]);

    if (sharedResult.status === 'rejected') {
      return res.status(502).json({
        success: false,
        error: 'SHARED_ASSIGNMENT_STATE_UNAVAILABLE',
        message: 'No se pudo actualizar el estado de la cartera compartida; intenta refrescar de nuevo.',
      });
    }
    const sharedManagement = sharedResult.value;

    const assignedAgentIdsByCode = new Map<string, string[]>();
    for (const row of portfolio.assignments) {
      const existing = assignedAgentIdsByCode.get(row.codigo_cliente);
      if (existing) {
        existing.push(row.agente_id);
      } else {
        assignedAgentIdsByCode.set(row.codigo_cliente, [row.agente_id]);
      }
    }

    const agentNameById = new Map(
      portfolio.agents.map((agent) => [agent.id, agent.nombre]),
    );
    const clients = activeSapRows
      .map((rawClient) => {
        const client = toClient(rawClient, country);
        const code = getSapClientCode(rawClient);
        const assignedAgentIds = assignedAgentIdsByCode.get(code) || [];
        return {
          ...client,
          assignedAgentId: assignedAgentIds[0],
          assignedAgentIds,
          assignedAgentName: assignedAgentIds.length
            ? assignedAgentIds.map((agentId) => agentNameById.get(agentId)).filter(Boolean).join(' / ')
            : 'Sin asignar',
          isFixedAssignment: assignedAgentIds.length > 0,
          isSharedAssignment: assignedAgentIds.length > 1,
        };
      })
      .filter((client) => context.agent.rol === 'admin' || assignedClientCodes.has(client.code))
      .map((client) => {
        const code = String(client.code).trim().toUpperCase();
        if (!sharedManagement.sharedCodes.has(code)) return client;
        const history = sharedManagement.historyByCode.get(code) || [];
        const latest = history[0];
        return {
          ...client,
          isSharedAssignment: true,
          sharedManagementHistory: history,
          ...(latest ? {
            state: latest.state,
            lastManagementDate: latest.at,
            lastManagementType: latest.channel,
          } : {}),
        };
      });

    const sanSnapshots = sanResult.status === 'fulfilled'
      ? sanResult.value
      : new Map<string, {
          daysArrears: number;
          moraRange: string;
          totalDebt: number;
          verifiedAt: string;
        }>();
    const sanMoraWarning = sanResult.status === 'rejected'
      ? 'No se pudo actualizar la mora verificada en SAN; se conserva la cartera y la agenda actual.'
      : undefined;
    const clientsWithSanSnapshot = clients.map((client) => {
      const snapshot = sanSnapshots.get(String(client.code).trim().toUpperCase());
      return snapshot
        ? {
          ...client,
          totalDebt: snapshot.totalDebt,
          daysArrears: snapshot.daysArrears,
          moraRange: snapshot.moraRange,
          debtVerified: true,
          sanMoraVerifiedAt: snapshot.verifiedAt,
        }
        : client;
    });

    return res.status(200).json({
      success: true,
      count: clientsWithSanSnapshot.length,
      pais: country,
      lastSync: portfolio.lastSync,
      ...(sanMoraWarning ? { sanMoraWarning } : {}),
      clients: clientsWithSanSnapshot,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('SAP_')) {
      const status = error.message === 'SAP_NOT_CONFIGURED' ? 503 : 502;
      return res.status(status).json({ success: false, error: error.message });
    }
    return res.status(502).json({ success: false, error: 'SAP_REQUEST_FAILED' });
  }
}
