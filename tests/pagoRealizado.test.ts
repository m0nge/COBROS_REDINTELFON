import assert from 'node:assert/strict';
import test from 'node:test';
import pagoRealizadoHandler from '../server/routes/pagoRealizado.ts';

function recorder() {
  return {
    statusCode: 200,
    body: null as Record<string, any> | null,
    setHeader() {},
    status(code: number) { this.statusCode = code; return this; },
    json(body: Record<string, any>) { this.body = body; return this; },
  };
}

test('admin payment registration from Escalados rejects clients without an open escalation', async () => {
  const original = globalThis.fetch;
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/auth/v1/user')) return Response.json({ id: 'auth-1' });
    if (url.pathname.endsWith('/rest/v1/agentes')) {
      return Response.json([{ id: 'admin-1', auth_id: 'auth-1', nombre: 'Admin', email: 'admin@example.invalid', pais: 'SV', rol: 'admin', estado: 'activo' }]);
    }
    if (url.pathname.endsWith('/rest/v1/escalaciones_criticas')) return Response.json([]);
    throw new Error(`Unexpected request ${url.pathname}`);
  }) as typeof fetch;

  try {
    const res = recorder();
    await pagoRealizadoHandler({
      method: 'POST',
      headers: { authorization: 'Bearer unit-test' },
      body: {
        pais: 'SV', codigo_cliente: 'CL001', mes: '2026-11', fecha_pago: '2026-11-25',
        persona_pago: 'Cliente', tipo_gestion: 'Email', escalado: true,
      },
    }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body?.error, 'CLIENT_NOT_ESCALATED');
  } finally {
    globalThis.fetch = original;
  }
});

test('keeps the payment in the database when Make telegestion fails', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalMakeWebhookUrl = process.env.MAKE_TELEGESTION_WEBHOOK_URL;
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const month = today.slice(0, 7);
  const receiptPath = 'SV/CL001/admin-1/proof.pdf';
  let rpcPayload: Record<string, any> | undefined;
  let makePayload: Record<string, any> | undefined;
  let closedEscalation: Record<string, any> | undefined;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.MAKE_TELEGESTION_WEBHOOK_URL = 'https://make.example.invalid/hooks/telegestion';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/auth/v1/user')) return json({ id: 'auth-1' });
    if (url.pathname.endsWith('/rest/v1/agentes')) {
      return json([{ id: 'admin-1', auth_id: 'auth-1', nombre: 'Admin', email: 'admin@example.invalid', pais: 'SV', rol: 'admin', estado: 'activo' }]);
    }
    if (url.pathname.endsWith('/storage/v1/object/list/comprobantes-pago')) {
      return json([{ name: 'proof.pdf' }]);
    }
    if (url.pathname.endsWith('/rest/v1/clientes')) {
      return json([{ id: 'client-1', codigo: 'CL001', nombre: 'Cliente', correo: '', phone1: '', phone2: '', celular: '' }]);
    }
    if (url.pathname.endsWith('/rest/v1/escalaciones_criticas')) {
      if (init?.method === 'PATCH') {
        closedEscalation = JSON.parse(String(init.body || '{}'));
        return new Response(null, { status: 204 });
      }
      return json([{ id: 'escalation-1' }]);
    }
    if (url.pathname.endsWith('/rest/v1/rpc/register_payment_management')) {
      rpcPayload = JSON.parse(String(init?.body || '{}'));
      return json('management-1');
    }
    if (url.hostname === 'make.example.invalid') {
      makePayload = JSON.parse(String(init?.body || '{}'));
      return json({ message: 'Unavailable' }, 503);
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  }) as typeof fetch;

  try {
    const res = recorder();
    await pagoRealizadoHandler({
      method: 'POST',
      headers: { authorization: 'Bearer unit-test' },
      body: {
        pais: 'SV',
        codigo_cliente: 'CL001',
        mes: month,
        fecha_pago: today,
        monto_pagado: 125.5,
        persona_pago: 'Cliente',
        tipo_gestion: 'Email',
        fecha_agenda: today,
        escalado: true,
        valores_dinamicos: {
          scheduledForDate: today,
          paymentDate: today,
          paymentEvidencePath: receiptPath,
          sanTipificationCode: '202',
          gestionado: 'S',
          correo1: null,
          correo2: null,
          contactPhone: '70000000',
        },
        comprobante: {
          path: receiptPath,
          nombre: 'proof.pdf',
          tipo: 'application/pdf',
          tamano: 1024,
        },
      },
    }, res);

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body?.makeSync?.status, 'failed');
    assert.equal(res.body?.makeSync?.httpStatus, 503);
    assert.equal(rpcPayload?.p_monto_recuperado, 125.5);
    assert.equal(rpcPayload?.p_valores_dinamicos.paymentAmount, 125.5);
    assert.equal(rpcPayload?.p_valores_dinamicos.paymentSanMonthAmount, 125.5);
    assert.equal(rpcPayload?.p_valores_dinamicos.paymentSanVerifiedAt, undefined);
    assert.equal(closedEscalation?.estado, 'Cerrado');
    assert.equal(makePayload?.monto_recuperado, '125.5');
    assert.equal(makePayload?.tipo_gestion, '202');
    assert.equal(makePayload?.monto_promesa, '0');
    assert.equal(makePayload?.paymentEvidencePath, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalMakeWebhookUrl === undefined) delete process.env.MAKE_TELEGESTION_WEBHOOK_URL;
    else process.env.MAKE_TELEGESTION_WEBHOOK_URL = originalMakeWebhookUrl;
  }
});
