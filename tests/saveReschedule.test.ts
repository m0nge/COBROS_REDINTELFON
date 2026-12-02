import assert from 'node:assert/strict';
import test from 'node:test';
import handler from '../server/routes/saveReschedule.ts';
import { getElSalvadorDateKey } from '../server/managementDates.ts';

const REQUEST_ID = '81226d77-26d9-41f6-bc87-586822bda22b';

function recorder() {
  return {
    statusCode: 200,
    body: null as Record<string, any> | null,
    setHeader() {},
    status(code: number) { this.statusCode = code; return this; },
    json(body: Record<string, any>) { this.body = body; return this; },
  };
}

function nextDateForWeekday(weekday: number) {
  const date = new Date(`${getElSalvadorDateKey()}T12:00:00Z`);
  do {
    date.setUTCDate(date.getUTCDate() + 1);
  } while (date.getUTCDay() !== weekday);
  return date.toISOString().slice(0, 10);
}

function setupFetch() {
  const requests: Array<{ method: string; path: string; body?: Record<string, any> }> = [];
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSapApiKey = process.env.SAP_API_KEY;
  let inserted = false;
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.SAP_API_KEY = 'unit-test-only';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.replace('/rest/v1/', '');
    requests.push({ method, path, body });

    if (url.pathname.endsWith('/auth/v1/user')) return Response.json({ id: 'auth-user-1' });
    if (url.hostname === 'sapapi.red.com.sv') {
      return Response.json([{ Codigo: 'CL001', gestor: 'Agent Example' }]);
    }
    if (path === 'agentes') {
      return Response.json([{
        id: 'agent-1',
        auth_id: 'auth-user-1',
        nombre: 'Agent Example',
        email: 'agent@example.invalid',
        pais: 'SV',
        rol: 'agente',
        estado: 'activo',
      }]);
    }
    if (path === 'asignaciones_cartera_fija') {
      return Response.json([{ codigo_cliente: 'CL001' }]);
    }
    if (path === 'clientes') return Response.json([{ id: 'client-1' }]);
    if (path === 'bitacora_gestiones') {
      if (method === 'GET') return Response.json(inserted ? [{ id: 'management-1' }] : []);
      inserted = true;
      return Response.json([{ id: 'management-1', valores_dinamicos: body.valores_dinamicos }]);
    }
    throw new Error(`Unexpected ${method} ${url.pathname}`);
  }) as typeof fetch;

  return {
    requests,
    restore() {
      globalThis.fetch = originalFetch;
      if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = originalSupabaseUrl;
      if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
      if (originalSapApiKey === undefined) delete process.env.SAP_API_KEY;
      else process.env.SAP_API_KEY = originalSapApiKey;
    },
  };
}

function request(fechaReprogramacion: string) {
  return {
    method: 'POST',
    headers: { authorization: 'Bearer unit-test-access-token' },
    body: {
      pais: 'SV',
      codigo_cliente: 'CL001',
      request_id: REQUEST_ID,
      fecha_agenda: getElSalvadorDateKey(),
      fecha_reprogramacion: fechaReprogramacion,
      tipo_gestion: 'Llamada',
      motivo: 'Cliente pidió seguimiento',
      numero_llamada: 2,
    },
  };
}

test('saves a confirmed reprogramming and retries idempotently', async () => {
  const env = setupFetch();
  const first = recorder();
  const second = recorder();
  try {
    const targetDate = nextDateForWeekday(1);
    await handler(request(targetDate), first);
    await handler(request(targetDate), second);

    assert.equal(first.statusCode, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body, { success: true, id: 'management-1' });
    assert.deepEqual(second.body, { success: true, id: 'management-1', alreadySaved: true });
    const insert = env.requests.find((entry) => entry.method === 'POST' && entry.path === 'bitacora_gestiones');
    assert.equal(env.requests.filter((entry) => entry.method === 'POST' && entry.path === 'bitacora_gestiones').length, 1);
    assert.ok(insert?.body);
    assert.equal(insert.body.acuerdo, 'Sin Acuerdo');
    assert.equal(insert.body.contacto_exitoso, 'Si');
    assert.equal(insert.body.valores_dinamicos.estado, 'Reprogramado');
    assert.equal(insert.body.valores_dinamicos.rescheduleDate, targetDate);
    assert.equal(insert.body.valores_dinamicos.localAuditId, REQUEST_ID);
  } finally {
    env.restore();
  }
});

test('rejects a weekend reprogramming without writing it', async () => {
  const env = setupFetch();
  const response = recorder();
  try {
    await handler(request(nextDateForWeekday(6)), response);
    assert.equal(response.statusCode, 422);
    assert.equal(response.body?.error, 'INVALID_RESCHEDULE_DATE');
    assert.equal(env.requests.some((entry) => entry.method === 'POST'), false);
  } finally {
    env.restore();
  }
});
