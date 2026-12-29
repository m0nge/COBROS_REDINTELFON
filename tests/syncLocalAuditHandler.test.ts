import assert from 'node:assert/strict';
import test from 'node:test';
import syncLocalAuditHandler from '../server/routes/syncLocalAudit.ts';
import { getElSalvadorDateKey, getNextBusinessDayKey } from '../server/managementDates.ts';
import { clearSapCobrosPortfolioCache } from '../server/sapCobrosPortfolio.ts';

async function runSync(
  source: 'live' | 'general-portfolio',
  existingRows: Array<Record<string, unknown>> = [],
  webhookStatus = 200,
  actorRole: 'agente' | 'admin' = 'agente',
  clientAssigned = true,
  firstInsertFailure?: 'before-commit' | 'after-commit',
  scheduledForDateOverride?: string,
  recordOverrides: Record<string, unknown> = {},
) {
  clearSapCobrosPortfolioCache();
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
  const timestamp = new Date(`${today}T10:00:00-06:00`).toISOString();
  const nextDay = new Date(`${today}T12:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const nextDayKey = nextDay.toISOString().slice(0, 10);
  const scheduledForDate = scheduledForDateOverride || today;
  const actorId = actorRole === 'admin' ? 'admin-1' : 'agent-1';
  const actorName = actorRole === 'admin' ? 'Admin Example' : 'Agent Example';
  const actorEmail = actorRole === 'admin' ? 'admin@example.invalid' : 'agent@example.invalid';
  const promiseDate = nextDayKey.slice(0, 7) === today.slice(0, 7) ? nextDayKey : today;
  const requests: Array<{ method: string; url: string }> = [];
  let insertedRows: Array<Record<string, any>> = [];
  let bitacoraInsertAttempts = 0;
  const makeBodies: Array<Record<string, unknown>> = [];

  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.MAKE_TELEGESTION_WEBHOOK_URL = 'https://make.example.invalid/hooks/telegestion';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method || 'GET').toUpperCase();
    requests.push({ method, url: url.toString() });

    if (url.hostname === 'sapapi.red.com.sv') {
      return Response.json(clientAssigned ? [{ Codigo: 'CL001', codigocobros: 'AGENT' }] : []);
    }
    if (url.hostname === 'make.example.invalid') {
      makeBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response('OK', { status: webhookStatus });
    }
    if (url.pathname.endsWith('/auth/v1/user')) {
      return Response.json({ id: 'auth-user-1', email: actorEmail });
    }
    if (url.pathname.endsWith('/rest/v1/agentes')) {
      if (url.searchParams.has('auth_id')) {
        return Response.json([{
          id: actorId,
          auth_id: 'auth-user-1',
          nombre: actorName,
          email: actorEmail,
          telefono: null,
          pais: 'SV',
          rol: actorRole,
          estado: 'activo',
          avatar_url: null,
          extension_pbx: null,
          tasa_efectividad: null,
        }]);
      }
      return Response.json([{
        id: 'agent-1',
        auth_id: 'auth-user-1',
        nombre: 'Agent Example',
        email: 'agent@example.invalid',
        telefono: null,
        pais: 'SV',
        rol: 'agente',
        estado: 'activo',
        avatar_url: null,
        extension_pbx: null,
        tasa_efectividad: null,
      }]);
    }
    if (url.pathname.endsWith('/rest/v1/asignaciones_cartera_fija')) {
      return Response.json([{ codigo_cliente: 'CL001' }]);
    }
    if (url.pathname.endsWith('/rest/v1/clientes')) {
      return Response.json([{ id: 'client-1', codigo: 'CL001' }]);
    }
    if (url.pathname.endsWith('/rest/v1/bitacora_gestiones')) {
      if (method === 'POST') {
        const submittedRows = JSON.parse(String(init?.body || '[]'));
        bitacoraInsertAttempts += 1;
        if (bitacoraInsertAttempts === 1 && firstInsertFailure === 'before-commit') {
          return Response.json({ message: 'temporary database failure' }, { status: 503 });
        }
        if (bitacoraInsertAttempts === 1 && firstInsertFailure === 'after-commit') {
          existingRows.push(...submittedRows);
          return Response.json({ message: 'response lost after commit' }, { status: 503 });
        }
        insertedRows = submittedRows;
        return Response.json(
          insertedRows.map((row, index) => ({ ...row, id: `management-${index + 1}` })),
          { status: 201 },
        );
      }
      const scheduledDateFilter = url.searchParams.get('valores_dinamicos->>scheduledForDate');
      if (scheduledDateFilter) {
        const requestedDate = scheduledDateFilter.replace(/^eq\./, '');
        return Response.json(existingRows.filter((row) => {
          const values = row.valores_dinamicos && typeof row.valores_dinamicos === 'object'
            ? row.valores_dinamicos as Record<string, unknown>
            : {};
          return String(values.scheduledForDate || '').slice(0, 10) === requestedDate;
        }));
      }
      const createdAtFilter = url.searchParams.get('and');
      if (createdAtFilter) {
        const [, from, to] = createdAtFilter.match(/created_at\.gte\.([^,]+),created_at\.lt\.([^)]+)/) || [];
        return Response.json(existingRows.filter((row) => {
          const createdAt = Date.parse(String(row.created_at || ''));
          return from && to && createdAt >= Date.parse(from) && createdAt < Date.parse(to);
        }));
      }
      return Response.json(existingRows);
    }
    throw new Error(`Unexpected test request: ${url.pathname}`);
  }) as typeof fetch;

  const response = {
    statusCode: 200,
    body: null as Record<string, any> | null,
    setHeader() {},
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: Record<string, any>) {
      this.body = body;
      return this;
    },
  };

  try {
    await syncLocalAuditHandler({
      method: 'POST',
      headers: { authorization: 'Bearer unit-test-access-token' },
      body: {
        pais: 'SV',
        mode: 'commit',
        source,
        records: [{
          id: `audit-${source}`,
          timestamp,
          date: today,
          scheduledForDate,
          time: '10:00',
          agentId: actorId,
          agentName: actorName,
          clientCode: 'CL001',
          clientName: 'Client Example',
          country: 'SV',
          channel: 'WhatsApp',
          contactSuccess: 'Si',
          agreement: 'Promesa de Pago',
          committedAmount: 125,
          deadlineDate: promiseDate,
          observations: 'Test management',
          status: 'Contactado',
          dynamicValues: {
            localAuditId: 'audit-test-1',
            scheduledForDate,
            contactChannel: 'WhatsApp',
            promiseTime: '10:00',
            sanTipificationCode: '200',
            gestionado: 'S',
            correo1: 'client@example.invalid',
            correo2: null,
            contactPhone: '70000000',
            ...((recordOverrides.dynamicValues as Record<string, unknown>) || {}),
          },
          ...Object.fromEntries(
            Object.entries(recordOverrides).filter(([key]) => key !== 'dynamicValues'),
          ),
        }],
      },
    }, response);

    return {
      response,
      insertedRows,
      existingRows,
      makeBodies,
      requests,
      today,
      bitacoraInsertAttempts,
    };
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalMakeWebhookUrl === undefined) delete process.env.MAKE_TELEGESTION_WEBHOOK_URL;
    else process.env.MAKE_TELEGESTION_WEBHOOK_URL = originalMakeWebhookUrl;
  }
}

function existingManagement(overrides: Record<string, unknown> = {}) {
  return {
    id: 'management-existing',
    cliente_id: 'client-1',
    agente_id: 'agent-1',
    tipo_gestion: 'WhatsApp',
    acuerdo: 'Sin Acuerdo',
    contacto_exitoso: 'No',
    fecha_limite_pago: null,
    monto_comprometido: 0,
    validacion_exitosa: true,
    created_at: new Date().toISOString(),
    valores_dinamicos: {
      localAuditId: 'audit-existing',
      scheduledForDate: new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/El_Salvador',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date()),
      estado: 'Contactado',
    },
    ...overrides,
  };
}

test('persists a live management using only columns in the documented schema', async () => {
  const { response, insertedRows, makeBodies, requests, today } = await runSync('live');

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.success, true);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(response.body?.makeSync?.status, 'saved');
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
  assert.equal(makeBodies[0].codigo_cliente, 'CL001');
  assert.equal(makeBodies[0].tipo_gestion, '200');
  assert.equal(makeBodies[0].gestionado, 'S');
  assert.equal(makeBodies[0].monto_promesa, '125');
  assert.equal(makeBodies[0].monto_recuperado, '125');
  assert.equal(insertedRows[0].fecha_agendada, undefined);
  assert.equal(insertedRows[0].valores_dinamicos.scheduledForDate, today);
  assert.equal(requests.some((request) => request.url.includes('fecha_agendada')), false);
  assert.equal(
    requests.filter((request) =>
      request.method === 'POST' && request.url.includes('/rest/v1/bitacora_gestiones')
    ).length,
    1,
  );
  assert.ok(
    requests.findIndex((request) => request.url.includes('/rest/v1/bitacora_gestiones'))
    < requests.findIndex((request) => request.url.includes('make.example.invalid')),
  );
});

test('saves a promise for next month while keeping the management in the current agenda', async () => {
  const today = getElSalvadorDateKey();
  const [year, month] = today.split('-').map(Number);
  const nextMonthPromiseDate = new Date(Date.UTC(year, month, 15)).toISOString().slice(0, 10);
  const { response, insertedRows, today: managementDate } = await runSync(
    'live',
    [],
    200,
    'agente',
    true,
    undefined,
    today,
    { deadlineDate: nextMonthPromiseDate },
  );

  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(insertedRows[0].fecha_limite_pago, nextMonthPromiseDate);
  assert.equal(insertedRows[0].valores_dinamicos.scheduledForDate, managementDate);
});

test('retries a transient database failure before the management is stored', async () => {
  const { response, insertedRows, makeBodies, bitacoraInsertAttempts } = await runSync(
    'live',
    [],
    200,
    'agente',
    true,
    'before-commit',
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.success, true);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(response.body?.makeSync?.status, 'saved');
  assert.equal(bitacoraInsertAttempts, 2);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
});

test('verifies a committed management before retrying an ambiguous database failure', async () => {
  const { response, insertedRows, existingRows, makeBodies, bitacoraInsertAttempts } = await runSync(
    'live',
    [],
    200,
    'agente',
    true,
    'after-commit',
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.success, true);
  assert.equal(response.body?.importedCount, 0);
  assert.equal(response.body?.alreadyPresentCount, 1);
  assert.equal(bitacoraInsertAttempts, 1);
  assert.equal(existingRows.length, 1);
  assert.equal(insertedRows.length, 0);
  assert.equal(makeBodies.length, 1);
});

test('keeps a live management in the database when Make rejects the webhook', async () => {
  const { response, insertedRows, makeBodies } = await runSync('live', [], 503);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.success, true);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(response.body?.makeSync?.status, 'failed');
  assert.equal(response.body?.makeSync?.httpStatus, 503);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
});

test('allows an administrator to save a general-portfolio management', async () => {
  const { response, insertedRows } = await runSync(
    'general-portfolio',
    [],
    200,
    'admin',
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.success, true);
  assert.equal(response.body?.importedCount, 1, JSON.stringify(response.body));
  assert.equal(insertedRows.length, 1);
  assert.equal(insertedRows[0].agente_id, 'admin-1');
});

test('allows an agent to manage an unassigned client from the general portfolio', async () => {
  const { response, insertedRows, makeBodies, requests } = await runSync(
    'general-portfolio',
    [],
    200,
    'agente',
    false,
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(
    requests.some((request) => new URL(request.url).hostname === 'sapapi.red.com.sv'),
    false,
  );
  assert.equal(makeBodies.length, 1);
});

test('allows a general portfolio management after a same-day non-blocking management', async () => {
  const { response, insertedRows, makeBodies } = await runSync(
    'general-portfolio',
    [existingManagement()],
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
});

test('saves a new general portfolio promise even while an older promise is current', async () => {
  const existing = existingManagement({
    acuerdo: 'Promesa de Pago',
    contacto_exitoso: 'Sí',
    fecha_limite_pago: new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/El_Salvador',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date()),
    monto_comprometido: 100,
  });
  const { response, insertedRows, makeBodies } = await runSync('general-portfolio', [existing]);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
  assert.equal(insertedRows[0].monto_comprometido, 125);
  assert.equal(existing.monto_comprometido, 100);
});

test('saves a general portfolio follow-up before an existing reschedule date', async () => {
  const existing = existingManagement({
    valores_dinamicos: {
      localAuditId: 'previous-reschedule',
      estado: 'Reprogramado',
      rescheduleDate: '2099-12-20',
    },
  });
  const { response, insertedRows, makeBodies } = await runSync('general-portfolio', [existing]);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
});

test('allows a newer promise on live agenda to supersede an earlier same-day management', async () => {
  const { response, insertedRows, makeBodies } = await runSync('live', [existingManagement()]);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
});

test('allows saving a broken promise or same-day reschedule over an earlier management', async () => {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const { response, insertedRows, makeBodies } = await runSync(
    'live',
    [existingManagement({ acuerdo: 'Promesa de Pago', contacto_exitoso: 'Si' })],
    200,
    'agente',
    true,
    undefined,
    today,
    {
      agreement: 'Sin Acuerdo',
      deadlineDate: undefined,
      committedAmount: 0,
      status: 'Reprogramado',
      dynamicValues: {
        sanTipificationCode: '201',
        rescheduleDate: today,
      },
    },
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(insertedRows[0].valores_dinamicos.rescheduleDate, getNextBusinessDayKey(today));
  assert.equal(makeBodies.length, 1);
});

test('allows saving a no-contact phone reprogramming without selecting a PBX call', async () => {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const { response, insertedRows, makeBodies } = await runSync(
    'live',
    [],
    200,
    'agente',
    true,
    undefined,
    today,
    {
      channel: 'Llamada',
      contactSuccess: 'No',
      agreement: 'Sin Acuerdo',
      deadlineDate: undefined,
      committedAmount: 0,
      status: 'Reprogramado',
      dynamicValues: {
        contactChannel: 'Llamada',
        sanTipificationCode: '100',
        gestionado: 'S',
        rescheduleDate: today,
      },
    },
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 1);
  assert.equal(insertedRows.length, 1);
  assert.equal(makeBodies.length, 1);
});

test('treats a retried submission with the same localAuditId as already stored without duplicating', async () => {
  const { response, insertedRows, makeBodies } = await runSync('live', [
    existingManagement({
      valores_dinamicos: { localAuditId: 'audit-live', estado: 'Contactado' },
    }),
  ]);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body?.importedCount, 0);
  assert.equal(response.body?.alreadyPresentCount, 1);
  assert.equal(insertedRows.length, 0);
  assert.equal(makeBodies.length, 0);
});
