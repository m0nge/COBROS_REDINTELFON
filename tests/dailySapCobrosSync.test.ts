import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getDailySapCobrosSyncStatus,
  runSapCobrosCountrySync,
} from '../server/dailySapCobrosSync.ts';
import { clearSapCobrosPortfolioCache } from '../server/sapCobrosPortfolio.ts';

test('daily SAP sync mirrors 37 clients without owners as unassigned', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const codes = Array.from({ length: 37 }, (_, index) => `UNASSIGNED_TEST_${index + 1}`);
  const writes: Array<{ path: string; method: string; body?: unknown }> = [];
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  clearSapCobrosPortfolioCache('GT');

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== 'GET') writes.push({ path: url.pathname, method, body });

    if (url.hostname === 'sapapi.red.com.sv') {
      return Response.json(codes.map((Codigo) => ({
        Codigo,
        Nombre: `Cliente ${Codigo}`,
        gestor: '',
        codigocobros: '',
      })));
    }
    if (url.pathname.endsWith('/rest/v1/agentes')) return Response.json([]);
    if (url.pathname.endsWith('/rest/v1/clientes')) {
      if (method === 'POST') return new Response(null, { status: 204 });
      return Response.json(codes.map((codigo, index) => ({ id: `client-${index}`, codigo })));
    }
    if (url.pathname.endsWith('/rest/v1/asignaciones_cartera_fija')) {
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json([{
        pais: 'GT',
        codigo_cliente: codes[0],
        agente_id: 'old-owner',
      }]);
    }
    if (url.pathname.endsWith('/rest/v1/estado_cartera_mensual')) return Response.json([]);
    throw new Error(`Unexpected test request: ${method} ${url.pathname}`);
  }) as typeof fetch;

  try {
    const result = await runSapCobrosCountrySync('GT', true);
    assert.equal(result.clients, 37);
    assert.equal(result.assigned, 0);
    assert.equal(result.unassigned, 37);
    assert.equal(getDailySapCobrosSyncStatus('GT')?.state, 'success');
    assert.equal(
      writes.filter((write) => write.path.endsWith('/rest/v1/clientes') && write.method === 'POST')
        .flatMap((write) => write.body as Array<Record<string, unknown>>)
        .length,
      37,
    );
    assert.equal(
      writes.filter((write) => write.path.endsWith('/rest/v1/asignaciones_cartera_fija') && write.method === 'DELETE')
        .length,
      1,
    );
    assert.equal(
      writes.some((write) => write.path.endsWith('/rest/v1/asignaciones_cartera_fija') && write.method === 'POST'),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearSapCobrosPortfolioCache('GT');
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
  }
});

test('daily SAP sync saves known GT assignments while 37 unresolved owners stay unassigned', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSapApiKey = process.env.SAP_API_KEY;
  const clients = [
    { Codigo: 'GT-KNOWN-1', Nombre: 'Cliente conocido 1', gestor: 'KREYNA' },
    { Codigo: 'GT-KNOWN-2', Nombre: 'Cliente conocido 2', gestor: 'KARLA REYNA DE LEON' },
    { Codigo: 'GT-KNOWN-3', Nombre: 'Cliente conocido 3', gestor: 'MSANDOVAL' },
    ...Array.from({ length: 37 }, (_, index) => ({
      Codigo: `GT-UNASSIGNED-${index + 1}`,
      Nombre: `Cliente sin gestor ${index + 1}`,
      gestor: '',
      codigocobros: '',
    })),
  ];
  const codes = clients.map(({ Codigo }) => Codigo);
  const writes: Array<{ path: string; method: string; body?: unknown }> = [];
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.SAP_API_KEY = 'unit-test-only';
  clearSapCobrosPortfolioCache('GT');

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== 'GET') writes.push({ path: url.pathname, method, body });

    if (url.hostname === 'sapapi.red.com.sv') return Response.json(clients);
    if (url.pathname.endsWith('/rest/v1/agentes')) {
      return Response.json([
        { id: 'gt-1', nombre: 'Karla Reyna de Leon', email: 'kreyna@red.com.gt', pais: 'GT', rol: 'agente', estado: 'activo' },
        { id: 'gt-2', nombre: 'Miriam Sandoval Wong', email: 'mfsandoval@red.com.gt', pais: 'GT', rol: 'agente', estado: 'activo' },
      ]);
    }
    if (url.pathname.endsWith('/rest/v1/clientes')) {
      if (method === 'POST') return new Response(null, { status: 204 });
      return Response.json(codes.map((codigo, index) => ({ id: `client-${index}`, codigo })));
    }
    if (url.pathname.endsWith('/rest/v1/asignaciones_cartera_fija')) {
      if (method === 'POST' || method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json([]);
    }
    if (url.pathname.endsWith('/rest/v1/estado_cartera_mensual')) return Response.json([]);
    throw new Error(`Unexpected test request: ${method} ${url.pathname}`);
  }) as typeof fetch;

  try {
    const result = await runSapCobrosCountrySync('GT', true);
    assert.equal(result.clients, 40);
    assert.equal(result.assigned, 3);
    assert.equal(result.unassigned, 37);
    assert.equal(getDailySapCobrosSyncStatus('GT')?.state, 'success');
    const assignmentWrites = writes
      .filter((write) => write.path.endsWith('/rest/v1/asignaciones_cartera_fija') && write.method === 'POST')
      .flatMap((write) => write.body as Array<Record<string, unknown>>);
    assert.deepEqual(
      assignmentWrites.map((assignment) => assignment.codigo_cliente).sort(),
      ['GT-KNOWN-1', 'GT-KNOWN-2', 'GT-KNOWN-3'],
    );
    assert.equal(assignmentWrites.every((assignment) => assignment.pais === 'GT'), true);
  } finally {
    globalThis.fetch = originalFetch;
    clearSapCobrosPortfolioCache('GT');
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalSapApiKey === undefined) delete process.env.SAP_API_KEY;
    else process.env.SAP_API_KEY = originalSapApiKey;
  }
});
