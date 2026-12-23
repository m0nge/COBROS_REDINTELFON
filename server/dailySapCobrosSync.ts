import { scanAssignedPortfolioBalances } from './paymentReconciliation.js';
import {
  getSapClientCode,
  isActiveSapCobrosClient,
  refreshSapCobrosPortfolio,
  type SapCountry,
  type SapCobrosClient,
} from './sapCobrosPortfolio.js';
import { ApiAuthError, getSapPortfolioAssignmentRows, supabaseRestRequest } from './supabaseAuth.js';
import { getElSalvadorDateKey } from './managementDates.js';
import { resolveClientIdentity } from '../shared/clientIdentity.js';

export type SapCobrosSyncStatus = {
  country: SapCountry;
  state: 'running' | 'success' | 'error';
  attemptedAt: string;
  lastSync?: string;
  clients?: number;
  assigned?: number;
  unassigned?: number;
  warning?: string;
  error?: string;
};

const syncStatuses = new Map<SapCountry, SapCobrosSyncStatus>();
const runningSyncs = new Map<SapCountry, ReturnType<typeof syncCountry>>();

function getSyncErrorCode(error: unknown): string {
  if (error instanceof ApiAuthError) {
    const reference = error.message.match(/Referencia:\s*([A-Z0-9_:-]+)/)?.[1];
    return reference ? `${error.code}:${reference}` : error.code;
  }
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z0-9_:-]+$/.test(message) ? message : 'UNKNOWN_ERROR';
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = String(value).trim();
  return result || null;
}

function toClientIdentityRow(raw: SapCobrosClient, country: SapCountry) {
  const code = getSapClientCode(raw);
  const rawName = text(raw.Nombre || raw.nombre || raw.name || raw.Nombre_Cliente || raw.nombre_cliente);
  const identity = resolveClientIdentity(
    country,
    code,
    rawName,
    raw.clasificacion,
  );
  const name = identity.name || rawName;
  if (!code || !name) return null;
  return {
    codigo: code,
    nombre: name,
    pais: country,
    direccion: text(raw.address || raw.direccion),
    phone1: text(raw.phone1),
    phone2: text(raw.phone2),
    celular: text(raw.celular || raw.cell),
    departamento: text(raw.departamento),
    municipio: text(raw.municipio),
    correo: text(raw.correo || raw.email),
    clasificacion: text(raw.clasificacion),
    gestor_comercial: text(raw.gestorcomercial || raw.gestor_comercial),
    email_gestor: text(raw.emailgestor || raw.email_gestor),
    codigo_gestor: text(raw.codigogestor || raw.codigo_gestor),
  };
}

async function syncClientIdentityRows(country: SapCountry, clients: SapCobrosClient[]) {
  const rows = clients
    .map((client) => toClientIdentityRow(client, country))
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  for (let index = 0; index < rows.length; index += 100) {
    await supabaseRestRequest('clientes?on_conflict=codigo,pais', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows.slice(index, index + 100)),
    });
  }
}

async function loadClientIds(country: SapCountry, codes: string[]) {
  const ids = new Map<string, string>();
  for (let index = 0; index < codes.length; index += 100) {
    const params = new URLSearchParams({
      select: 'id,codigo',
      pais: `eq.${country}`,
      codigo: `in.(${codes.slice(index, index + 100).join(',')})`,
      limit: '1000',
    });
    const { body } = await supabaseRestRequest(`clientes?${params}`);
    if (!Array.isArray(body)) throw new Error('SAP_CLIENT_LOOKUP_INVALID');
    for (const row of body) {
      const code = String(row.codigo || '').trim().toUpperCase();
      const id = String(row.id || '').trim();
      if (code && id) ids.set(code, id);
    }
  }
  return ids;
}

async function loadExistingAssignments(country: SapCountry) {
  const rows: Array<Record<string, unknown>> = [];
  for (let offset = 0; ; offset += 1000) {
    const params = new URLSearchParams({
      select: 'pais,codigo_cliente,agente_id',
      pais: `eq.${country}`,
      order: 'codigo_cliente.asc,agente_id.asc',
      limit: '1000',
      offset: String(offset),
    });
    const { body } = await supabaseRestRequest(`asignaciones_cartera_fija?${params}`);
    if (!Array.isArray(body)) throw new Error('SAP_ASSIGNMENT_LOOKUP_INVALID');
    rows.push(...body);
    if (body.length < 1000) break;
  }
  return rows;
}

async function syncAssignmentMirror(
  country: SapCountry,
  codes: string[],
  desiredAssignments: Array<{ pais: SapCountry; codigo_cliente: string; agente_id: string }>,
) {
  const clientIds = await loadClientIds(country, codes);
  const desired = new Map<string, { pais: SapCountry; codigo_cliente: string; agente_id: string; cliente_id: string }>();
  for (const assignment of desiredAssignments) {
    const clientId = clientIds.get(assignment.codigo_cliente);
    if (!clientId) throw new Error('SAP_ASSIGNMENT_CLIENT_ID_MISSING');
    const key = `${assignment.codigo_cliente}:${assignment.agente_id}`;
    desired.set(key, { ...assignment, cliente_id: clientId });
  }

  const existing = await loadExistingAssignments(country);
  const existingKeys = new Set<string>();
  for (const row of existing) {
    const code = String(row.codigo_cliente || '').trim().toUpperCase();
    const agentId = String(row.agente_id || '').trim();
    const key = `${code}:${agentId}`;
    existingKeys.add(key);
    if (desired.has(key)) continue;
    const params = new URLSearchParams({
      pais: `eq.${country}`,
      codigo_cliente: `eq.${code}`,
      agente_id: `eq.${agentId}`,
    });
    await supabaseRestRequest(`asignaciones_cartera_fija?${params}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
  }

  const missing = [...desired.entries()]
    .filter(([key]) => !existingKeys.has(key))
    .map(([, assignment]) => ({
      ...assignment,
      source_sheet: country,
      source_row: null,
    }));
  for (let index = 0; index < missing.length; index += 100) {
    await supabaseRestRequest('asignaciones_cartera_fija?on_conflict=cliente_id,agente_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(missing.slice(index, index + 100)),
    });
  }
}

async function syncCountry(country: SapCountry) {
  const portfolio = await getSapPortfolioAssignmentRows(country);
  const activeClients = portfolio.clients.filter(isActiveSapCobrosClient);
  const codes = [...new Set(activeClients.map(getSapClientCode).filter(Boolean))];
  const activeAssignments = portfolio.assignments.filter((row) => codes.includes(row.codigo_cliente));

  await syncClientIdentityRows(country, activeClients);
  await syncAssignmentMirror(country, codes, activeAssignments);
  let sanSummary: unknown = null;
  let sanWarning: string | undefined;
  try {
    sanSummary = await scanAssignedPortfolioBalances(
      country,
      new Set(activeAssignments.map((row) => row.codigo_cliente)),
    );
  } catch {
    sanWarning = 'SAN_BALANCE_SCAN_FAILED';
  }
  return {
    country,
    clients: codes.length,
    assigned: new Set(activeAssignments.map((row) => row.codigo_cliente)).size,
    unassigned: Math.max(0, codes.length - new Set(activeAssignments.map((row) => row.codigo_cliente)).size),
    lastSync: portfolio.lastSync,
    sanSummary,
    sanWarning,
  };
}

export async function runSapCobrosCountrySync(country: SapCountry, forceRefresh = false) {
  const running = runningSyncs.get(country);
  if (running) return running;
  const operation = (async () => {
    const attemptedAt = new Date().toISOString();
    syncStatuses.set(country, { country, state: 'running', attemptedAt });
    try {
      if (forceRefresh) await refreshSapCobrosPortfolio(country);
      const result = await syncCountry(country);
      syncStatuses.set(country, {
        country,
        state: 'success',
        attemptedAt,
        lastSync: result.lastSync,
        clients: result.clients,
        assigned: result.assigned,
        unassigned: result.unassigned,
        warning: result.sanWarning,
      });
      return result;
    } catch (error) {
      syncStatuses.set(country, {
        country,
        state: 'error',
        attemptedAt,
        error: getSyncErrorCode(error),
      });
      throw error;
    }
  })();
  runningSyncs.set(country, operation);
  try {
    return await operation;
  } finally {
    if (runningSyncs.get(country) === operation) runningSyncs.delete(country);
  }
}

export function getDailySapCobrosSyncStatus(country: SapCountry) {
  return syncStatuses.get(country) || null;
}

function nextDailySyncDelayMs(now = new Date()): number {
  const localDate = getElSalvadorDateKey(now);
  const [year, month, day] = localDate.split('-').map(Number);
  const nextRun = Date.UTC(year, month - 1, day + 1, 6, 5, 0);
  return Math.max(1000, nextRun - now.getTime());
}

export async function runDailySapCobrosSync() {
  for (const country of ['SV', 'GT'] as const) {
    try {
      const result = await runSapCobrosCountrySync(country);
      console.info(
        `[SAP daily sync] ${result.country}: ${result.clients} clients, ${result.assigned} assigned, ${result.unassigned} unassigned.`,
      );
    } catch (error) {
      console.error(`[SAP daily sync] ${country} failed: ${getSyncErrorCode(error)}.`);
    }
  }
}

export function startDailySapCobrosSync() {
  let timer: ReturnType<typeof setTimeout>;
  const runAndSchedule = async () => {
    await runDailySapCobrosSync();
    timer = setTimeout(runAndSchedule, nextDailySyncDelayMs());
  };
  void runAndSchedule();
  return () => clearTimeout(timer);
}
