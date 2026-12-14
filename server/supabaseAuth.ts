import {
  getSapCobrosPortfolio,
  mapSapPortfolioAssignments,
  type SapCountry,
  type SapPortfolioAgent,
  type SapPortfolioAssignment,
} from './sapCobrosPortfolio.js';
import { isInactiveSapClientCode } from './sapInactivePortfolio.js';

export interface AgentProfileRow {
  id: string;
  auth_id: string | null;
  nombre: string;
  email: string;
  telefono: string | null;
  pais: 'SV' | 'GT';
  rol: 'admin' | 'agente';
  estado: 'activo' | 'inactivo' | 'en_pausa';
  avatar_url: string | null;
  extension_pbx: string | null;
  tasa_efectividad: number | null;
}

export interface AuthenticatedAgent {
  authUser: { id: string; email?: string };
  agent: AgentProfileRow;
  supabaseUrl: string;
  serviceRoleKey: string;
}

export class ApiAuthError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
  ) {
    super(message);
  }
}

export function getSupabaseAdminConfig() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new ApiAuthError('Falta configurar el servicio de autenticación en el servidor.', 503, 'AUTH_NOT_CONFIGURED');
  }
  return { supabaseUrl: supabaseUrl.replace(/\/+$/, ''), serviceRoleKey };
}

function bearerToken(req: any) {
  const value = Array.isArray(req.headers?.authorization)
    ? req.headers.authorization[0]
    : req.headers?.authorization || req.headers?.Authorization;
  return String(value || '').match(/^Bearer\s+(.+)$/i)?.[1] || '';
}

const AUTH_CACHE_TTL_MS = 30 * 1000;
const AUTH_CACHE_MAX_ENTRIES = 200;
const PORTFOLIO_ASSIGNMENTS_CACHE_TTL_MS = 30 * 1000;
const authContextCache = new Map<string, { context: AuthenticatedAgent; expiresAt: number }>();
const portfolioAssignmentsCache = new Map<string, {
  value: { clients: Record<string, unknown>[]; agents: AgentProfileRow[]; assignments: SapPortfolioAssignment[]; lastSync: string };
  expiresAt: number;
}>();

export async function authenticateAgentRequest(req: any, requireAdmin = false): Promise<AuthenticatedAgent> {
  const token = bearerToken(req);
  if (!token) throw new ApiAuthError('Inicia sesión para continuar.', 401, 'UNAUTHORIZED');

  const useCache = process.env.NODE_ENV === 'production';
  if (useCache) {
    const cached = authContextCache.get(token);
    if (cached && cached.expiresAt > Date.now()) {
      if (requireAdmin && cached.context.agent.rol !== 'admin') {
        throw new ApiAuthError('Se requiere un perfil de administrador activo.', 403, 'ADMIN_REQUIRED');
      }
      return cached.context;
    }
    if (cached) authContextCache.delete(token);
  }

  const { supabaseUrl, serviceRoleKey } = getSupabaseAdminConfig();
  let authResponse: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${token}`,
        },
        cache: 'no-store',
      });
    } catch {
      authResponse = null;
    }
    if (authResponse && (authResponse.ok || authResponse.status === 401 || authResponse.status === 403)) break;
  }
  if (!authResponse || (!authResponse.ok && authResponse.status !== 401 && authResponse.status !== 403)) {
    // A Supabase outage or rate limit is not an expired session; the client may retry.
    throw new ApiAuthError('No se pudo verificar la sesión en este momento. Intenta de nuevo.', 503, 'AUTH_UNAVAILABLE');
  }
  if (!authResponse.ok) throw new ApiAuthError('La sesión es inválida o expiró.', 401, 'UNAUTHORIZED');

  const authUser = await authResponse.json();
  const profileResponse = await fetch(
    `${supabaseUrl}/rest/v1/agentes?select=id,auth_id,nombre,email,telefono,pais,rol,estado,avatar_url,extension_pbx,tasa_efectividad&auth_id=eq.${encodeURIComponent(authUser.id)}&limit=1`,
    {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      cache: 'no-store',
    },
  );
  if (!profileResponse.ok) {
    throw new ApiAuthError('No se pudo verificar el perfil del usuario.', 503, 'PROFILE_LOOKUP_FAILED');
  }

  const profiles = await profileResponse.json() as AgentProfileRow[];
  const agent = Array.isArray(profiles) ? profiles[0] : undefined;
  if (!agent || agent.estado !== 'activo') {
    throw new ApiAuthError('La cuenta no tiene un perfil activo enlazado en public.agentes.', 403, 'PROFILE_INACTIVE_OR_MISSING');
  }
  if (requireAdmin && agent.rol !== 'admin') {
    throw new ApiAuthError('Se requiere un perfil de administrador activo.', 403, 'ADMIN_REQUIRED');
  }

  const result: AuthenticatedAgent = { authUser, agent, supabaseUrl, serviceRoleKey };
  if (useCache) {
    if (authContextCache.size >= AUTH_CACHE_MAX_ENTRIES) {
      const oldestKey = authContextCache.keys().next().value;
      if (oldestKey) authContextCache.delete(oldestKey);
    }
    authContextCache.set(token, { context: result, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
  }
  return result;
}

export function assertAgentCountryAccess(context: AuthenticatedAgent, country: string) {
  if (country !== context.agent.pais) {
    throw new ApiAuthError('No tienes acceso a los datos de este país.', 403, 'COUNTRY_ACCESS_DENIED');
  }
}

function toSapPortfolioAgent(row: AgentProfileRow): SapPortfolioAgent {
  return {
    id: row.id,
    name: row.nombre,
    email: row.email,
    country: row.pais,
    role: row.rol,
    status: row.estado,
  };
}

export async function getSapPortfolioAssignmentRows(
  country: SapCountry,
  context?: AuthenticatedAgent,
): Promise<{ clients: Record<string, unknown>[]; agents: AgentProfileRow[]; assignments: SapPortfolioAssignment[]; lastSync: string }> {
  const useCache = process.env.NODE_ENV === 'production';
  if (useCache) {
    const cached = portfolioAssignmentsCache.get(country);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }
  const [portfolio, agentResult] = await Promise.all([
    getSapCobrosPortfolio(country),
    supabaseRestRequest(
      `agentes?${new URLSearchParams({
        select: 'id,auth_id,nombre,email,telefono,pais,rol,estado,avatar_url,extension_pbx,tasa_efectividad',
        pais: `eq.${country}`,
        rol: 'eq.agente',
        estado: 'eq.activo',
        order: 'nombre.asc',
        limit: '1000',
      })}`,
      {},
      context,
    ),
  ]);
  if (!Array.isArray(agentResult.body)) {
    throw new ApiAuthError('No se pudo cargar el equipo para asignar la cartera SAP.', 502, 'AGENT_ROSTER_UNAVAILABLE');
  }
  const agents = agentResult.body as AgentProfileRow[];
  const value = {
    clients: portfolio.clients,
    agents,
    assignments: mapSapPortfolioAssignments(
      portfolio.clients,
      agents.map(toSapPortfolioAgent),
      country,
    ),
    lastSync: portfolio.lastSync,
  };
  if (useCache) {
    portfolioAssignmentsCache.set(country, {
      value,
      expiresAt: Date.now() + PORTFOLIO_ASSIGNMENTS_CACHE_TTL_MS,
    });
  }
  return value;
}

export async function getAssignedClientCodes(context: AuthenticatedAgent): Promise<Set<string>> {
  const portfolio = await getSapPortfolioAssignmentRows(context.agent.pais, context);
  if (context.agent.rol === 'admin') {
    return new Set(
      portfolio.clients
        .map((row) => String(
          row.Codigo || row.codigo || row.code || row.Codigo_Cliente || row.codigo_cliente || '',
        ).trim().toUpperCase())
        .filter(Boolean),
    );
  }
  return new Set(
    portfolio.assignments
      .filter((row) => row.agente_id === context.agent.id)
      .map((row) => row.codigo_cliente),
  );
}

export async function getAssignedClientCodesForAgent(
  context: AuthenticatedAgent,
  agentId: string,
): Promise<Set<string>> {
  if (context.agent.rol !== 'admin') {
    throw new ApiAuthError('Se requiere un perfil de administrador activo.', 403, 'ADMIN_REQUIRED');
  }

  const agentParams = new URLSearchParams({
    select: 'id,auth_id,nombre,email,telefono,pais,rol,estado,avatar_url,extension_pbx,tasa_efectividad',
    id: `eq.${agentId}`,
    pais: `eq.${context.agent.pais}`,
    rol: 'eq.agente',
    limit: '1',
  });
  const { body: agentRows } = await supabaseRestRequest(`agentes?${agentParams}`, {}, context);
  const agent = Array.isArray(agentRows) ? agentRows[0] as AgentProfileRow | undefined : undefined;
  if (!agent) {
    throw new ApiAuthError('El agente no existe en el país seleccionado.', 404, 'AGENT_NOT_FOUND');
  }
  const portfolio = await getSapCobrosPortfolio(context.agent.pais);
  return new Set(
    mapSapPortfolioAssignments(
      portfolio.clients,
      [{ ...toSapPortfolioAgent(agent), status: 'activo' }],
      context.agent.pais,
    ).map((row) => row.codigo_cliente),
  );
}

export async function assertAgentClientAccess(
  context: AuthenticatedAgent,
  country: string,
  clientCode: string,
) {
  assertAgentCountryAccess(context, country);
  const normalizedCode = clientCode.trim().toUpperCase();
  if (!normalizedCode) {
    throw new ApiAuthError('Código de cliente requerido.', 400, 'CLIENT_REQUIRED');
  }
  if (context.agent.rol === 'admin') return;
  const assignedCodes = await getAssignedClientCodes(context);
  if (!assignedCodes.has(normalizedCode)) {
    const normalizedCountry = country.trim().toUpperCase() as SapCountry;
    const isInactive = (normalizedCountry === 'SV' || normalizedCountry === 'GT')
      ? await isInactiveSapClientCode(normalizedCountry, normalizedCode)
      : false;
    if (!isInactive) {
      throw new ApiAuthError('Este cliente no pertenece a tu cartera asignada.', 403, 'CLIENT_ACCESS_DENIED');
    }
  }
}

export async function supabaseRestRequest(
  path: string,
  init: RequestInit = {},
  config = getSupabaseAdminConfig(),
) {
  const headers = new Headers(init.headers);
  headers.set('apikey', config.serviceRoleKey);
  headers.set('Authorization', `Bearer ${config.serviceRoleKey}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  let response: Response;
  try {
    response = await fetch(`${config.supabaseUrl}/rest/v1/${path}`, {
      ...init,
      headers,
      cache: 'no-store',
    });
  } catch {
    throw new ApiAuthError(
      'No se pudo conectar a la base de datos.',
      503,
      'DATABASE_UNAVAILABLE',
    );
  }
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    const upstreamCode = body && typeof body === 'object' && typeof body.code === 'string'
      && /^[A-Z0-9]{3,10}$/i.test(body.code.trim())
      ? body.code.trim().toUpperCase()
      : '';
    const isSchemaMismatch = upstreamCode === '42703' || upstreamCode === 'PGRST204';
    const message = isSchemaMismatch
      ? 'El esquema de la base de datos no contiene una columna requerida.'
      : response.status === 409
      ? 'El registro entra en conflicto con información existente.'
      : 'La consulta a la base de datos falló.';
    const reference = upstreamCode || `HTTP_${response.status}`;
    throw new ApiAuthError(
      `${message} Referencia: ${reference}.`,
      response.status >= 500 ? 502 : response.status,
      'DATABASE_REQUEST_FAILED',
    );
  }
  return { body, response };
}

export async function supabaseAuthAdminRequest(
  path: string,
  init: RequestInit = {},
  config = getSupabaseAdminConfig(),
) {
  const headers = new Headers(init.headers);
  headers.set('apikey', config.serviceRoleKey);
  headers.set('Authorization', `Bearer ${config.serviceRoleKey}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const response = await fetch(`${config.supabaseUrl}/auth/v1/admin/users${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    throw new ApiAuthError('No se pudo actualizar la cuenta de autenticación.', response.status >= 500 ? 502 : response.status, 'AUTH_ACCOUNT_REQUEST_FAILED');
  }
  return body;
}

export function respondAuthError(res: any, error: unknown) {
  if (error instanceof ApiAuthError) {
    return res.status(error.status).json({ success: false, error: error.code, message: error.message });
  }
  return res.status(500).json({ success: false, error: 'INTERNAL_ERROR', message: 'Ocurrió un error inesperado en el servidor.' });
}
