import { getElSalvadorDateKey } from './managementDates.js';

export type SapCountry = 'SV' | 'GT';
export type SapCobrosClient = Record<string, unknown>;

export type SapPortfolioAgent = {
  id: string;
  name?: string;
  email?: string;
  country?: string;
  role?: string;
  status?: string;
  nombre?: string;
  pais?: string;
  rol?: string;
  estado?: string;
};

export type SapPortfolioAssignment = {
  pais: SapCountry;
  codigo_cliente: string;
  agente_id: string;
};

export type SapPortfolioSnapshot = {
  country: SapCountry;
  clients: SapCobrosClient[];
  dateKey: string;
  lastSync: string;
};

const snapshots = new Map<SapCountry, SapPortfolioSnapshot>();
const refreshes = new Map<SapCountry, Promise<SapPortfolioSnapshot>>();

export function clearSapCobrosPortfolioCache(country?: SapCountry) {
  if (country) {
    snapshots.delete(country);
    refreshes.delete(country);
    return;
  }
  snapshots.clear();
  refreshes.clear();
}

function cleanText(value: unknown): string {
  return String(value ?? '').trim();
}

export function getSapClientCode(client: SapCobrosClient): string {
  return cleanText(
    client.Codigo || client.codigo || client.code || client.Codigo_Cliente || client.codigo_cliente,
  ).toUpperCase();
}

export function isActiveSapCobrosClient(client: SapCobrosClient): boolean {
  const status = cleanText(
    client.estatus || client.status || client.estado || client.Estatus || client.Status || client.Estado,
  ).toUpperCase();
  return !(
    status.includes('INACT')
    || status.includes('BAJA')
    || status.includes('CANCEL')
    || status.includes('SUSPEND')
    || status === 'NO ACTIVO'
    || status === 'NO'
  );
}

function normalizedIdentity(value: unknown): string {
  return cleanText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function identityAliases(value: unknown): string[] {
  const rawName = cleanText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const words = rawName.match(/[A-Z0-9]+/g) || [];
  const aliases = [normalizedIdentity(rawName)].filter(Boolean);
  const firstWord = words[0];
  if (!firstWord) return [...new Set(aliases)];
  for (let index = 1; index < words.length; index += 1) {
    aliases.push(`${firstWord[0]}${words[index]}`);
    aliases.push(`${words.slice(0, index).map((word) => word[0]).join('')}${words[index]}`);
  }
  return [...new Set(aliases)];
}

function ownerIdentities(client: SapCobrosClient): string[] {
  return [
    client.codigocobros,
    client.gestor,
    client.cobro,
    client.Cobro,
    client.Cobros,
    client.cobros,
    client.Gestor,
    client.Agente,
    client.agente,
    client.SlpName,
  ]
    .flatMap((value) => cleanText(value).split(/[;/|,]+/))
    .flatMap(identityAliases)
    .filter(Boolean);
}

function agentIdentities(agent: SapPortfolioAgent): string[] {
  const email = cleanText(agent.email).split('@')[0];
  return [...new Set([
    ...identityAliases(agent.name || agent.nombre),
    normalizedIdentity(email),
  ].filter(Boolean))];
}

function matchesOwner(owner: string, agentIdentity: string): boolean {
  if (owner === agentIdentity) return true;
  return Math.min(owner.length, agentIdentity.length) >= 5
    && (owner.startsWith(agentIdentity) || agentIdentity.startsWith(owner));
}

function isActiveAgent(agent: SapPortfolioAgent): boolean {
  const role = cleanText(agent.role || agent.rol).toLowerCase();
  const status = cleanText(agent.status || agent.estado).toLowerCase();
  return role === 'agente' && status === 'activo';
}

export function mapSapPortfolioAssignments(
  clients: SapCobrosClient[],
  agents: SapPortfolioAgent[],
  country: SapCountry,
): SapPortfolioAssignment[] {
  const activeAgents = agents.filter((agent) =>
    String(agent.country || agent.pais || '').trim().toUpperCase() === country
    && isActiveAgent(agent)
    && cleanText(agent.id),
  );
  const assignments: SapPortfolioAssignment[] = [];

  for (const client of clients) {
    const clientCode = getSapClientCode(client);
    if (!clientCode || !isActiveSapCobrosClient(client)) continue;
    const owners = ownerIdentities(client);
    if (owners.length === 0) continue;
    for (const agent of activeAgents) {
      const identities = agentIdentities(agent);
      if (owners.some((owner) => identities.some((identity) => matchesOwner(owner, identity)))) {
        assignments.push({
          pais: country,
          codigo_cliente: clientCode,
          agente_id: cleanText(agent.id),
        });
      }
    }
  }

  return assignments;
}

export function mapExactSapPortfolioOwnerAssignments(
  clients: SapCobrosClient[],
  agents: SapPortfolioAgent[],
  country: SapCountry,
): SapPortfolioAssignment[] {
  const activeAgents = agents.filter((agent) =>
    String(agent.country || agent.pais || '').trim().toUpperCase() === country
    && isActiveAgent(agent)
    && cleanText(agent.id),
  );
  const assignments: SapPortfolioAssignment[] = [];

  for (const client of clients) {
    const clientCode = getSapClientCode(client);
    if (!clientCode) continue;
    const owners = [
      client.codigocobros,
      client.CodigoCobros,
      client.CodCobros,
      client.codCobros,
      client.U_Cobros,
      client.u_cobros,
      client.Cobros,
      client.cobros,
      client.cobro,
      client.Cobro,
      client.gestor,
      client.Gestor,
      client.Agente,
      client.agente,
      client.Cobrador,
      client.cobrador,
      client.SlpName,
      client.Owner,
      client.owner,
    ]
      .flatMap((value) => cleanText(value).split(/[;/|,]+/))
      .map(normalizedIdentity)
      .filter(Boolean);
    if (owners.length === 0) continue;

    const canonicalMatches = activeAgents.filter((agent) => {
      const canonicalIdentities = [
        agent.name || agent.nombre,
        cleanText(agent.email).split('@')[0],
      ].map(normalizedIdentity).filter(Boolean);
      return owners.some((owner) => canonicalIdentities.includes(owner));
    });
    const matches = canonicalMatches.length > 0
      ? canonicalMatches
      : activeAgents.filter((agent) => {
        const aliases = agentIdentities(agent);
        return owners.some((owner) => aliases.includes(owner));
      });

    for (const agent of matches) {
      assignments.push({
        pais: country,
        codigo_cliente: clientCode,
        agente_id: cleanText(agent.id),
      });
    }
  }

  return assignments;
}

export function mapAllSapPortfolioOwnerAssignments(
  clients: SapCobrosClient[],
  agents: SapPortfolioAgent[],
  country: SapCountry,
): SapPortfolioAssignment[] {
  const activeAgents = agents.filter((agent) =>
    String(agent.country || agent.pais || '').trim().toUpperCase() === country
    && isActiveAgent(agent)
    && cleanText(agent.id),
  );
  const assignments: SapPortfolioAssignment[] = [];

  for (const client of clients) {
    const clientCode = getSapClientCode(client);
    if (!clientCode) continue;
    const owners = ownerIdentities(client);
    if (owners.length === 0) continue;
    for (const agent of activeAgents) {
      const identities = agentIdentities(agent);
      if (owners.some((owner) => identities.some((identity) => matchesOwner(owner, identity)))) {
        assignments.push({
          pais: country,
          codigo_cliente: clientCode,
          agente_id: cleanText(agent.id),
        });
      }
    }
  }

  return assignments;
}

export async function refreshSapCobrosPortfolio(country: SapCountry): Promise<SapPortfolioSnapshot> {
  const pending = refreshes.get(country);
  if (pending) return pending;

  const refresh = (async () => {
    const apiKey = process.env.SAP_API_KEY;
    if (!apiKey) throw new Error('SAP_NOT_CONFIGURED');

    const url = new URL('https://sapapi.red.com.sv/api/Cliente/clienteasignadocobros');
    url.searchParams.set('var_pais', country);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: 'GET',
        headers: { 'X-API-KEY': apiKey, Accept: 'application/json' },
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch {
      throw new Error('SAP_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) throw new Error(`SAP_HTTP_${response.status}`);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error('SAP_INVALID_JSON');
    }
    if (!Array.isArray(payload)) throw new Error('SAP_INVALID_RESPONSE');

    const clients = payload.filter((item): item is SapCobrosClient =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );
    if (clients.length === 0) throw new Error('SAP_EMPTY_PORTFOLIO');

    const snapshot: SapPortfolioSnapshot = {
      country,
      clients,
      dateKey: getElSalvadorDateKey(),
      lastSync: new Date().toISOString(),
    };
    snapshots.set(country, snapshot);
    return snapshot;
  })();

  refreshes.set(country, refresh);
  try {
    return await refresh;
  } finally {
    if (refreshes.get(country) === refresh) refreshes.delete(country);
  }
}

export async function getSapCobrosPortfolio(country: SapCountry): Promise<SapPortfolioSnapshot> {
  const currentDateKey = getElSalvadorDateKey();
  const cached = snapshots.get(country);
  if (cached?.dateKey === currentDateKey) return cached;
  return refreshSapCobrosPortfolio(country);
}

export async function refreshAllSapCobrosPortfolios(): Promise<PromiseSettledResult<SapPortfolioSnapshot>[]> {
  return Promise.allSettled([
    refreshSapCobrosPortfolio('SV'),
    refreshSapCobrosPortfolio('GT'),
  ]);
}
