import { getElSalvadorDateKey } from './managementDates.js';
import { getInvoices, summarizeSanPortfolioInvoices } from './paymentReconciliation.js';
import { supabaseRestRequest } from './supabaseAuth.js';
import {
  getSapCobrosPortfolio,
  mapExactSapPortfolioOwnerAssignments,
  mapAllSapPortfolioOwnerAssignments,
  type SapCountry,
  type SapPortfolioAgent,
} from './sapCobrosPortfolio.js';

export interface SapInactiveClient {
  code: string;
  name: string;
  status: 'Inactivo';
  country: SapCountry;
  codigocobros?: string;
  gestor?: string;
}

export interface InactiveFillerClient extends SapInactiveClient {
  isInactive: true;
  daysArrears: number;
  totalDebt: number;
  moraRange: string;
  debtVerified: true;
  ownerAgentId?: string;
  ownerAgentName?: string;
}

interface InactiveSnapshot {
  country: SapCountry;
  clients: SapInactiveClient[];
  codes: Set<string>;
  dateKey: string;
  lastSync: string;
}

const inactiveSnapshots = new Map<SapCountry, InactiveSnapshot>();
const inactiveRefreshes = new Map<SapCountry, Promise<InactiveSnapshot>>();
const inactiveBackgroundScans = new Map<SapCountry, Promise<void>>();
const inactiveProbeAttempts = new Map<SapCountry, { dateKey: string; codes: Set<string> }>();

const BACKGROUND_SCAN_MAX_CLIENTS = 300;
const BACKGROUND_SCAN_CONCURRENCY = 6;
const OWNER_CACHE_TTL_MS = 5 * 60 * 1000;
const OWNER_HISTORY_CHUNK_SIZE = 100;
const OWNER_HISTORY_PAGE_SIZE = 1000;
type InactiveOwnership = {
  ownersByCode: Map<string, Set<string>>;
  agentNamesById: Map<string, string>;
};
const inactiveOwnerCaches = new Map<SapCountry, { ownership: InactiveOwnership; expiresAt: number }>();

function cardCodeSortNumber(code: string): number {
  const digits = String(code || '').replace(/\D/g, '');
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function clearSapInactivePortfolioCache(country?: SapCountry) {
  if (country) {
    inactiveSnapshots.delete(country);
    inactiveRefreshes.delete(country);
    inactiveProbeAttempts.delete(country);
    return;
  }
  inactiveSnapshots.clear();
  inactiveRefreshes.clear();
  inactiveProbeAttempts.clear();
}

function getInactiveApiKey(): string {
  return String(process.env.SAP_INACTIVE_API_KEY || process.env.SAP_API_KEY || '').trim();
}

function getInactiveProbeAttemptCodes(country: SapCountry, dateKey: string): Set<string> {
  const current = inactiveProbeAttempts.get(country);
  if (current?.dateKey === dateKey) return current.codes;
  const codes = new Set<string>();
  inactiveProbeAttempts.set(country, { dateKey, codes });
  return codes;
}

export function parseInactiveSapPayload(
  payload: unknown,
  country: SapCountry,
): SapInactiveClient[] {
  const rows = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? (
        Array.isArray((payload as Record<string, unknown>).data)
          ? (payload as Record<string, unknown>).data as unknown[]
          : Array.isArray((payload as Record<string, unknown>).clientes)
            ? (payload as Record<string, unknown>).clientes as unknown[]
            : Array.isArray((payload as Record<string, unknown>).result)
              ? (payload as Record<string, unknown>).result as unknown[]
              : []
      )
      : [];
  if (rows.length === 0) return [];
  const seen = new Set<string>();
  const clients: SapInactiveClient[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const code = String(
      record.CardCode || record.cardCode || record.Codigo || record.codigo || record.code || '',
    ).trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const name = String(
      record.CardName || record.cardName || record.Nombre || record.nombre || record.name || code,
    ).trim();
    const codigocobros = String(
      record.codigocobros
      || record.CodigoCobros
      || record.CodCobros
      || record.codCobros
      || record.U_Cobros
      || record.u_cobros
      || record.Cobros
      || record.cobros
      || '',
    ).trim();
    const gestor = String(
      record.gestor
      || record.Gestor
      || record.Agente
      || record.agente
      || record.Cobrador
      || record.cobrador
      || record.SlpName
      || record.Owner
      || record.owner
      || record.cobro
      || record.Cobro
      || '',
    ).trim();
    clients.push({
      code,
      name: name || code,
      status: 'Inactivo',
      country,
      ...(codigocobros ? { codigocobros } : {}),
      ...(gestor ? { gestor } : {}),
    });
  }
  return clients;
}

export async function refreshSapInactivePortfolio(country: SapCountry): Promise<InactiveSnapshot> {
  const pending = inactiveRefreshes.get(country);
  if (pending) return pending;

  const refresh = (async () => {
    const apiKey = getInactiveApiKey();
    if (!apiKey) throw new Error('SAP_INACTIVE_NOT_CONFIGURED');

    const url = new URL('https://sapapi.red.com.sv/api/Cliente/consultainactivo');
    url.searchParams.set('var_pais', country);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: 'GET',
        headers: { 'x-api-key': apiKey, Accept: 'application/json' },
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch {
      throw new Error('SAP_INACTIVE_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) throw new Error(`SAP_INACTIVE_HTTP_${response.status}`);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error('SAP_INACTIVE_INVALID_JSON');
    }
    const clients = parseInactiveSapPayload(payload, country);
    const snapshot: InactiveSnapshot = {
      country,
      clients,
      codes: new Set(clients.map((client) => client.code)),
      dateKey: getElSalvadorDateKey(),
      lastSync: new Date().toISOString(),
    };
    inactiveSnapshots.set(country, snapshot);
    return snapshot;
  })();

  inactiveRefreshes.set(country, refresh);
  try {
    return await refresh;
  } finally {
    if (inactiveRefreshes.get(country) === refresh) inactiveRefreshes.delete(country);
  }
}

export async function getSapInactivePortfolio(country: SapCountry): Promise<InactiveSnapshot> {
  const currentDateKey = getElSalvadorDateKey();
  const cached = inactiveSnapshots.get(country);
  if (cached?.dateKey === currentDateKey) return cached;
  return refreshSapInactivePortfolio(country);
}

export async function isInactiveSapClientCode(
  country: SapCountry,
  clientCode: string,
): Promise<boolean> {
  const normalized = String(clientCode || '').trim().toUpperCase();
  if (!normalized) return false;
  try {
    const snapshot = await getSapInactivePortfolio(country);
    return snapshot.codes.has(normalized);
  } catch {
    return false;
  }
}

/**
 * Selects verified positive-mora inactive clients sorted by lowest daysArrears
 * first (e.g. 30 days before 365 days) to fill remaining daily agenda slots
 * strictly after all active clients have been scheduled.
 */
export function sortInactiveFillersByLowestMora<
  T extends { code: string; daysArrears: number; totalDebt: number; debtVerified?: boolean }
>(clients: Iterable<T>): T[] {
  return [...clients]
    .filter((client) =>
      client.debtVerified !== false
      && Number.isFinite(Number(client.daysArrears))
      && Number(client.daysArrears) > 0
      && Number.isFinite(Number(client.totalDebt))
      && Number(client.totalDebt) > 0
    )
    .sort((left, right) => {
      const moraDiff = Number(left.daysArrears) - Number(right.daysArrears);
      if (moraDiff !== 0) return moraDiff;
      const debtDiff = Number(right.totalDebt) - Number(left.totalDebt);
      if (debtDiff !== 0) return debtDiff;
      return left.code.localeCompare(right.code);
    });
}

export interface InactiveFillerSelectionResult {
  clients: InactiveFillerClient[];
  totalInactive: number;
  cachedPositive: number;
  blockedOwnerCodes: string[];
  eligibleOwnerCount: number;
  candidateCount: number;
  scanPending: boolean;
}

export function filterInactiveCandidatesForAgent(
  candidates: SapInactiveClient[],
  ownerAgentIdsByCode: Map<string, Set<string>>,
  requestingAgentId?: string,
): {
  allowedCandidates: SapInactiveClient[];
  ownedByRequestingAgentCodes: Set<string>;
  blockedOwnerCodes: string[];
} {
  const normalizedAgentId = String(requestingAgentId || '').trim();
  const allowedCandidates: SapInactiveClient[] = [];
  const ownedByRequestingAgentCodes = new Set<string>();
  const blockedOwnerCodes: string[] = [];

  for (const client of candidates) {
    const owners = ownerAgentIdsByCode.get(client.code);
    if (normalizedAgentId) {
      if (owners?.size === 1 && owners.has(normalizedAgentId)) {
        ownedByRequestingAgentCodes.add(client.code);
        allowedCandidates.push(client);
      } else {
        blockedOwnerCodes.push(client.code);
      }
      continue;
    }
    allowedCandidates.push(client);
  }

  return { allowedCandidates, ownedByRequestingAgentCodes, blockedOwnerCodes };
}

export function preferLatestInactiveHistoryOwners(
  ownersByCode: Map<string, Set<string>>,
  historyRows: Array<Record<string, unknown>>,
  inactiveCodes: Set<string>,
  activeAgentIds: Set<string>,
  resolvedCodes = new Set<string>(),
): void {
  for (const row of historyRows) {
    const client = Array.isArray(row.clientes) ? row.clientes[0] : row.clientes;
    const code = client && typeof client === 'object'
      ? String((client as Record<string, unknown>).codigo || '').trim().toUpperCase()
      : '';
    const agentId = String(row.agente_id || '').trim();
    if (!code || !inactiveCodes.has(code) || !activeAgentIds.has(agentId) || resolvedCodes.has(code)) continue;
    ownersByCode.set(code, new Set([agentId]));
    resolvedCodes.add(code);
  }
}

export function applyAuthoritativeSapInactiveOwners(
  ownersByCode: Map<string, Set<string>>,
  inactiveClients: SapInactiveClient[],
  activeAgents: SapPortfolioAgent[],
  country: SapCountry,
): Set<string> {
  const authoritativeClients = inactiveClients.filter((client) =>
    Boolean(client.codigocobros || client.gestor),
  );
  const authoritativeCodes = new Set(authoritativeClients.map((client) => client.code));
  const assignmentsByCode = new Map<string, Set<string>>();

  for (const assignment of mapExactSapPortfolioOwnerAssignments(
    authoritativeClients.map((client) => ({
      Codigo: client.code,
      codigocobros: client.codigocobros || '',
      gestor: client.gestor || '',
    })),
    activeAgents,
    country,
  )) {
    const owners = assignmentsByCode.get(assignment.codigo_cliente) || new Set<string>();
    owners.add(assignment.agente_id);
    assignmentsByCode.set(assignment.codigo_cliente, owners);
  }

  for (const code of authoritativeCodes) {
    ownersByCode.set(code, assignmentsByCode.get(code) || new Set<string>());
  }

  return authoritativeCodes;
}

async function loadInactiveOwnerAgentIdsByCode(
  country: SapCountry,
  inactiveClients: SapInactiveClient[],
): Promise<InactiveOwnership> {
  if (process.env.NODE_ENV === 'production') {
    const cached = inactiveOwnerCaches.get(country);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.ownership;
    }
  }
  const ownersByCode = new Map<string, Set<string>>();
  const agentNamesById = new Map<string, string>();
  const addOwner = (codeRaw: unknown, agentIdRaw: unknown) => {
    const code = String(codeRaw || '').trim().toUpperCase();
    const agentId = String(agentIdRaw || '').trim();
    if (!code || !agentId) return;
    const set = ownersByCode.get(code) || new Set<string>();
    set.add(agentId);
    ownersByCode.set(code, set);
  };

  try {
    const [assignmentsResp, monthlyAssignmentsResp, agentsResp, sapPortfolio] = await Promise.all([
      supabaseRestRequest(
        `asignaciones_clientes?${new URLSearchParams({
          select: 'codigo_cliente,agente_id',
          pais: `eq.${country}`,
          limit: '10000',
        }).toString()}`,
      ).catch(() => ({ body: [] })),
      supabaseRestRequest(
        `asignaciones_cartera?${new URLSearchParams({
          select: 'agente_id,clientes!inner(codigo,pais)',
          'clientes.pais': `eq.${country}`,
          order: 'mes_periodo.desc',
          limit: '10000',
        }).toString()}`,
      ).catch(() => ({ body: [] })),
      supabaseRestRequest(
        `agentes?${new URLSearchParams({
          select: 'id,nombre,email,rol,estado,pais',
          pais: `eq.${country}`,
          rol: 'eq.agente',
          estado: 'eq.activo',
          limit: '200',
        }).toString()}`,
      ).catch(() => ({ body: [] })),
      getSapCobrosPortfolio(country).catch(() => null),
    ]);

    if (Array.isArray(assignmentsResp.body)) {
      for (const row of assignmentsResp.body as Array<Record<string, unknown>>) {
        addOwner(row.codigo_cliente, row.agente_id);
      }
    }

    if (Array.isArray(monthlyAssignmentsResp.body)) {
      for (const row of monthlyAssignmentsResp.body as Array<Record<string, unknown>>) {
        const client = Array.isArray(row.clientes) ? row.clientes[0] : row.clientes;
        if (client && typeof client === 'object') {
          addOwner((client as Record<string, unknown>).codigo, row.agente_id);
        }
      }
    }

    const activeAgents: SapPortfolioAgent[] = Array.isArray(agentsResp.body)
      ? (agentsResp.body as SapPortfolioAgent[])
      : [];
    const authoritativeOwnerCodes = applyAuthoritativeSapInactiveOwners(
      ownersByCode,
      inactiveClients,
      activeAgents,
      country,
    );
    const activeAgentIds = new Set(
      activeAgents.map((agent) => String(agent.id || '').trim()).filter(Boolean),
    );
    for (const agent of activeAgents) {
      const id = String(agent.id || '').trim();
      const name = String(agent.nombre || agent.name || '').trim();
      if (id && name) agentNamesById.set(id, name);
    }

    if (activeAgents.length > 0) {
      if (sapPortfolio?.clients?.length) {
        for (const assignment of mapAllSapPortfolioOwnerAssignments(sapPortfolio.clients, activeAgents, country)) {
          addOwner(assignment.codigo_cliente, assignment.agente_id);
        }
      }
      const inactiveWithOwner = inactiveClients
        .filter((client) => client.codigocobros || client.gestor)
        .map((client) => ({
          codigo: client.code,
          codigocobros: client.codigocobros || '',
          gestor: client.gestor || '',
        }));
      if (inactiveWithOwner.length > 0) {
        for (const assignment of mapAllSapPortfolioOwnerAssignments(inactiveWithOwner, activeAgents, country)) {
          addOwner(assignment.codigo_cliente, assignment.agente_id);
        }
      }

      const inactiveCodes = new Set(inactiveClients.map((client) => client.code));
      const inactiveCodeList = [...inactiveCodes].filter((code) => !authoritativeOwnerCodes.has(code));
      const historyChunks: string[][] = [];
      for (let index = 0; index < inactiveCodeList.length; index += OWNER_HISTORY_CHUNK_SIZE) {
        historyChunks.push(inactiveCodeList.slice(index, index + OWNER_HISTORY_CHUNK_SIZE));
      }
      let historyChunkCursor = 0;
      const historyWorkers = Array.from(
        { length: Math.min(6, historyChunks.length) },
        async () => {
          while (historyChunkCursor < historyChunks.length) {
            const codes = historyChunks[historyChunkCursor++];
            let offset = 0;
            const resolvedHistoryCodes = new Set<string>();
            while (true) {
              const params = new URLSearchParams({
                select: 'agente_id,clientes!inner(codigo,pais)',
                'clientes.pais': `eq.${country}`,
                'clientes.codigo': `in.(${codes.join(',')})`,
                agente_id: `in.(${[...activeAgentIds].join(',')})`,
                order: 'created_at.desc,id.desc',
                limit: String(OWNER_HISTORY_PAGE_SIZE),
                offset: String(offset),
              });
              const { body } = await supabaseRestRequest(`bitacora_gestiones?${params.toString()}`)
                .catch(() => ({ body: [] }));
              if (!Array.isArray(body)) break;
              preferLatestInactiveHistoryOwners(
                ownersByCode,
                body,
                inactiveCodes,
                activeAgentIds,
                resolvedHistoryCodes,
              );
              if (resolvedHistoryCodes.size >= codes.length || body.length < OWNER_HISTORY_PAGE_SIZE) break;
              offset += OWNER_HISTORY_PAGE_SIZE;
            }
          }
        },
      );
      await Promise.all(historyWorkers);
    }
  } catch {
    // Non-fatal: fall back to whatever ownership records were loaded.
  }

  if (process.env.NODE_ENV === 'production') {
    inactiveOwnerCaches.set(country, {
      ownership: { ownersByCode, agentNamesById },
      expiresAt: Date.now() + OWNER_CACHE_TTL_MS,
    });
  }
  return { ownersByCode, agentNamesById };
}

async function persistInactiveSanUpserts(upsertRows: Array<Record<string, unknown>>): Promise<void> {
  if (upsertRows.length === 0) return;
  try {
    for (let index = 0; index < upsertRows.length; index += 100) {
      await supabaseRestRequest('clientes?on_conflict=pais,codigo', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(upsertRows.slice(index, index + 100)),
      });
    }
  } catch {
    // Non-fatal: caller still returns verified fillers for today.
  }
}

function scheduleInactiveMoraBackgroundScan(
  country: SapCountry,
  remainingCandidates: SapInactiveClient[],
  attemptedCodes: Set<string>,
): void {
  if (remainingCandidates.length === 0 || inactiveBackgroundScans.has(country)) return;
  const batch = remainingCandidates.slice(0, BACKGROUND_SCAN_MAX_CLIENTS);
  const scan = (async () => {
    const todayKey = getElSalvadorDateKey();
    const upsertRows: Array<Record<string, unknown>> = [];
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(BACKGROUND_SCAN_CONCURRENCY, batch.length) },
      async () => {
        while (cursor < batch.length) {
          const current = batch[cursor++];
          attemptedCodes.add(current.code);
          const invoices = await getInvoices(country, current.code);
          if (!invoices) continue;
          const sanSummary = summarizeSanPortfolioInvoices(invoices, todayKey);
          if (!sanSummary) continue;
          upsertRows.push({
            pais: country,
            codigo: current.code,
            nombre: current.name,
            total_deuda: sanSummary.totalDebt,
            dias_mora: sanSummary.daysArrears,
            rango_mora: sanSummary.moraRange,
            updated_at: new Date().toISOString(),
          });
          if (upsertRows.length >= 20) {
            await persistInactiveSanUpserts(upsertRows.splice(0, upsertRows.length));
          }
        }
      },
    );
    await Promise.all(workers);
    await persistInactiveSanUpserts(upsertRows);
  })().finally(() => {
    inactiveBackgroundScans.delete(country);
  });
  inactiveBackgroundScans.set(country, scan);
}

export async function selectInactiveFillerClients(
  country: SapCountry,
  neededCount: number,
  excludeCodes: Iterable<string> = [],
  requestingAgentId?: string,
): Promise<InactiveFillerSelectionResult> {
  const target = Math.max(0, Math.min(40, Math.floor(neededCount)));
  if (target === 0) {
    return {
      clients: [],
      totalInactive: 0,
      cachedPositive: 0,
      blockedOwnerCodes: [],
      eligibleOwnerCount: 0,
      candidateCount: 0,
      scanPending: false,
    };
  }

  const excluded = new Set(
    [...excludeCodes].map((code) => String(code || '').trim().toUpperCase()).filter(Boolean),
  );
  const snapshot = await getSapInactivePortfolio(country);
  const ownership = requestingAgentId
    ? await loadInactiveOwnerAgentIdsByCode(country, snapshot.clients)
    : { ownersByCode: new Map<string, Set<string>>(), agentNamesById: new Map<string, string>() };
  const {
    allowedCandidates,
    ownedByRequestingAgentCodes,
    blockedOwnerCodes,
  } = filterInactiveCandidatesForAgent(snapshot.clients, ownership.ownersByCode, requestingAgentId);
  const candidates = allowedCandidates.filter((client) => !excluded.has(client.code));
  if (candidates.length === 0) {
    return {
      clients: [],
      totalInactive: snapshot.clients.length,
      cachedPositive: 0,
      blockedOwnerCodes,
      eligibleOwnerCount: allowedCandidates.length,
      candidateCount: 0,
      scanPending: inactiveBackgroundScans.has(country),
    };
  }

  const byCode = new Map(candidates.map((client) => [client.code, client]));
  const verified = new Map<string, InactiveFillerClient>();
  const freshlyCheckedZero = new Set<string>();
  const cachedPositive: Array<{ client: SapInactiveClient; daysArrears: number; totalDebt: number; moraRange: string }> = [];
  const seenInDb = new Set<string>();

  // 1. Check Supabase `clientes` for cached rows among inactive codes (in parallel batches).
  const candidateCodes = [...byCode.keys()];
  const candidateBatches: string[][] = [];
  for (let index = 0; index < candidateCodes.length; index += 100) {
    candidateBatches.push(candidateCodes.slice(index, index + 100));
  }
  let batchCursor = 0;
  const cacheWorkers = Array.from({ length: Math.min(6, candidateBatches.length) }, async () => {
    while (batchCursor < candidateBatches.length) {
      const batch = candidateBatches[batchCursor++];
      try {
        const params = new URLSearchParams({
          select: 'codigo,dias_mora,total_deuda,rango_mora,updated_at',
          pais: `eq.${country}`,
          codigo: `in.(${batch.join(',')})`,
          limit: '1000',
        });
        const { body } = await supabaseRestRequest(`clientes?${params.toString()}`);
        if (!Array.isArray(body)) continue;
        for (const row of body) {
          const code = String(row.codigo || '').trim().toUpperCase();
          const client = byCode.get(code);
          if (!client) continue;
          seenInDb.add(code);
          const daysArrears = Number(row.dias_mora);
          const totalDebt = Number(row.total_deuda);
          const moraRange = String(row.rango_mora || '0-30');
          const updatedAt = Date.parse(String(row.updated_at || ''));
          const isFresh = Number.isFinite(updatedAt) && Date.now() - updatedAt <= 24 * 60 * 60 * 1000;
          if (Number.isFinite(daysArrears) && daysArrears > 0 && Number.isFinite(totalDebt) && totalDebt > 0) {
            if (isFresh) {
              verified.set(code, {
                ...client,
                isInactive: true,
                daysArrears,
                totalDebt,
                moraRange,
                debtVerified: true,
              });
            } else {
              cachedPositive.push({ client, daysArrears, totalDebt, moraRange });
            }
          } else if (isFresh) {
            freshlyCheckedZero.add(code);
          }
        }
      } catch {
        // Fall through to live SAN probing if cached lookup fails.
      }
    }
  });
  await Promise.all(cacheWorkers);

  // Prioritize:
  // 1) Stale cached positive-mora candidates with low mora (<= 180 days), lowest first
  // 2) Unprobed newest CardCodes (numeric descending — newest inactive accounts have the lowest mora)
  // 3) Remaining stale cached positive-mora candidates, lowest first
  cachedPositive.sort((left, right) => left.daysArrears - right.daysArrears);
  const newestFirstCandidates = [...candidates].sort(
    (left, right) => cardCodeSortNumber(right.code) - cardCodeSortNumber(left.code)
      || right.code.localeCompare(left.code),
  );
  const prioritizedToProbe: SapInactiveClient[] = [];
  const attemptedCodes = getInactiveProbeAttemptCodes(country, getElSalvadorDateKey());
  const queued = new Set<string>([
    ...verified.keys(),
    ...freshlyCheckedZero,
    ...attemptedCodes,
  ]);

  for (const item of cachedPositive) {
    if (item.daysArrears <= 180 && !queued.has(item.client.code)) {
      queued.add(item.client.code);
      prioritizedToProbe.push(item.client);
    }
  }
  for (const client of newestFirstCandidates) {
    if (!queued.has(client.code) && !seenInDb.has(client.code)) {
      queued.add(client.code);
      prioritizedToProbe.push(client);
    }
  }
  for (const item of cachedPositive) {
    if (!queued.has(item.client.code)) {
      queued.add(item.client.code);
      prioritizedToProbe.push(item.client);
    }
  }
  for (const client of newestFirstCandidates) {
    if (!queued.has(client.code)) {
      queued.add(client.code);
      prioritizedToProbe.push(client);
    }
  }

  const countLowMoraVerified = () =>
    [...verified.values()].filter((client) =>
      client.daysArrears > 0 && client.daysArrears <= 90,
    ).length;
  if (
    countLowMoraVerified() < target
    && prioritizedToProbe.length > 0
    && !inactiveBackgroundScans.has(country)
  ) {
    scheduleInactiveMoraBackgroundScan(country, prioritizedToProbe, attemptedCodes);
  }

  const sortedVerified = sortInactiveFillersByLowestMora(verified.values());
  const ownedFirst = ownedByRequestingAgentCodes.size > 0
    ? [
        ...sortedVerified.filter((client) => ownedByRequestingAgentCodes.has(client.code)),
        ...sortedVerified.filter((client) => !ownedByRequestingAgentCodes.has(client.code)),
      ]
    : sortedVerified;

  return {
    clients: ownedFirst.slice(0, target).map((client) => {
      const owners = ownership.ownersByCode.get(client.code);
      if (!owners || owners.size !== 1) return client;
      const ownerAgentId = [...owners][0];
      const ownerAgentName = ownership.agentNamesById.get(ownerAgentId);
      return {
        ...client,
        ownerAgentId,
        ...(ownerAgentName ? { ownerAgentName } : {}),
      };
    }),
    totalInactive: snapshot.clients.length,
    cachedPositive: cachedPositive.length,
    blockedOwnerCodes,
    eligibleOwnerCount: allowedCandidates.length,
    candidateCount: candidates.length,
    scanPending: inactiveBackgroundScans.has(country),
  };
}
