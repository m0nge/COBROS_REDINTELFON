import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMakeTelegestionPayload,
  sendMakeTelegestion,
  sendMakeTelegestionWithResponseBudget,
  type MakeTelegestionInput,
} from '../server/makeTelegestion.ts';

const baseInput: MakeTelegestionInput = {
  clientCode: 'CL000001',
  clientName: 'Cliente de prueba',
  country: 'SV',
  username: 'agente@example.invalid',
  timestamp: '2026-06-15T16:00:00.000Z',
  tipificationCode: '200',
  managed: 'S',
  comment: 'Prometió pagar en la fecha acordada.',
  promiseDate: '2026-06-30',
  promiseTime: '10:00',
  promiseAmount: 125,
  email1: null,
  email2: null,
  contactPhone: '70000000',
};

test('builds the Make payload for a promise and schedules one day later', () => {
  assert.deepEqual(buildMakeTelegestionPayload(baseInput), {
    codigo_cliente: 'CL000001',
    nombre_cliente: 'Cliente de prueba',
    pais: 'SV',
    usuario: 'AGENTE',
    fecha_inicio: '2026-06-15 10:00',
    tipo_gestion: '200',
    comentario: 'Prometió pagar en la fecha acordada.',
    gestionado: 'S',
    proxima_llamada: '2026-07-01 10:00',
    monto_promesa: '125',
    fecha_promesa: '2026-06-30 10:00',
    monto_recuperado: '125',
    correo1: null,
    correo2: null,
    numero_contacto: '70000000',
  });
});

test('maps all non-promise classifications to a future reprogramming date and zero amounts', () => {
  const payload = buildMakeTelegestionPayload({
    ...baseInput,
    tipificationCode: '100',
    managed: 'N',
    promiseDate: undefined,
    promiseAmount: undefined,
    rescheduleDate: '2026-12-01',
  });

  assert.equal(payload?.tipo_gestion, '100');
  assert.equal(payload?.gestionado, 'N');
  assert.equal(payload?.fecha_promesa, '2026-12-01 10:00');
  assert.equal(payload?.proxima_llamada, '2026-12-01 10:00');
  assert.equal(payload?.monto_promesa, '0');
  assert.equal(payload?.monto_recuperado, '0');
});

test('records a no-contact attempt as managed while scheduling its follow-up', () => {
  const payload = buildMakeTelegestionPayload({
    ...baseInput,
    tipificationCode: '100',
    managed: 'S',
    promiseDate: undefined,
    promiseAmount: undefined,
    rescheduleDate: '2026-06-20',
  });

  assert.equal(payload?.gestionado, 'S');
  assert.equal(payload?.proxima_llamada, '2026-06-20 10:00');
});

test('maps payment-completed classifications without including the private receipt', () => {
  const payload = buildMakeTelegestionPayload({
    ...baseInput,
    tipificationCode: '209',
    paymentDate: '2026-06-15',
    paymentAmount: 200,
    promiseDate: undefined,
    promiseAmount: undefined,
  });

  assert.equal(payload?.tipo_gestion, '209');
  assert.equal(payload?.fecha_promesa, null);
  assert.equal(payload?.proxima_llamada, null);
  assert.equal(payload?.monto_promesa, '0');
  assert.equal(payload?.monto_recuperado, '200');
  assert.equal('paymentEvidencePath' in (payload || {}), false);
});

test('former close and escalation codes now save as reschedules', () => {
  for (const code of ['101', '405', '406', '409', '103', '203']) {
    const payload = buildMakeTelegestionPayload({
      ...baseInput,
      tipificationCode: code,
      managed: 'N',
      promiseDate: undefined,
      promiseAmount: undefined,
      rescheduleDate: '2026-06-20',
    });
    assert.equal(payload?.tipo_gestion, code);
    assert.equal(payload?.gestionado, 'N');
    assert.equal(payload?.fecha_promesa, '2026-06-20 10:00');
    assert.equal(payload?.proxima_llamada, '2026-06-20 10:00');
    assert.equal(payload?.monto_promesa, '0');
    assert.equal(payload?.monto_recuperado, '0');
  }
});

test('a promise or payment code saved without contact becomes a reschedule', () => {
  const payload = buildMakeTelegestionPayload({
    ...baseInput,
    tipificationCode: '404',
    managed: 'N',
    promiseDate: undefined,
    promiseAmount: undefined,
    rescheduleDate: '2026-06-20',
  });
  assert.equal(payload?.gestionado, 'N');
  assert.equal(payload?.fecha_promesa, '2026-06-20 10:00');
  assert.equal(payload?.proxima_llamada, '2026-06-20 10:00');
  assert.equal(payload?.monto_promesa, '0');
  assert.equal(buildMakeTelegestionPayload({ ...baseInput, tipificationCode: '413', managed: 'N' }), null);
});

test('requires valid type-specific data before making the external request', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.MAKE_TELEGESTION_WEBHOOK_URL;
  let requestCount = 0;
  process.env.MAKE_TELEGESTION_WEBHOOK_URL = 'https://make.example.invalid/hooks/telegestion';
  globalThis.fetch = (async () => {
    requestCount += 1;
    return new Response('accepted', { status: 200 });
  }) as typeof fetch;

  try {
    const result = await sendMakeTelegestion({
      ...baseInput,
      tipificationCode: '100',
      promiseDate: undefined,
      promiseAmount: undefined,
    });
    assert.deepEqual(result, { status: 'failed', reason: 'invalid_payload' });
    assert.equal(requestCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.MAKE_TELEGESTION_WEBHOOK_URL;
    else process.env.MAKE_TELEGESTION_WEBHOOK_URL = originalUrl;
  }
});

test('reports webhook success for any 2xx response and sends only the mapped payload', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.MAKE_TELEGESTION_WEBHOOK_URL;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  process.env.MAKE_TELEGESTION_WEBHOOK_URL = 'https://make.example.invalid/hooks/telegestion';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response('accepted', { status: 202 });
  }) as typeof fetch;

  try {
    const result = await sendMakeTelegestion(baseInput);
    assert.deepEqual(result, { status: 'saved', httpStatus: 202 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://make.example.invalid/hooks/telegestion');
    const headers = new Headers(calls[0].init?.headers);
    assert.equal(headers.get('Content-Type'), 'application/json');
    const body = JSON.parse(String(calls[0].init?.body));
    assert.equal(body.tipo_gestion, '200');
    assert.equal(body.paymentEvidencePath, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.MAKE_TELEGESTION_WEBHOOK_URL;
    else process.env.MAKE_TELEGESTION_WEBHOOK_URL = originalUrl;
  }
});

test('returns while a slow Make delivery continues in the background', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.MAKE_TELEGESTION_WEBHOOK_URL;
  let resolveBackgroundResult!: (status: string) => void;
  const backgroundResult = new Promise<string>((resolve) => {
    resolveBackgroundResult = resolve;
  });
  process.env.MAKE_TELEGESTION_WEBHOOK_URL = 'https://make.example.invalid/hooks/telegestion';
  globalThis.fetch = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 750));
    return new Response('accepted', { status: 200 });
  }) as typeof fetch;

  try {
    const result = await sendMakeTelegestionWithResponseBudget(baseInput, (settled) => {
      resolveBackgroundResult(settled.status);
    });

    assert.deepEqual(result, { status: 'pending' });
    assert.equal(await backgroundResult, 'saved');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.MAKE_TELEGESTION_WEBHOOK_URL;
    else process.env.MAKE_TELEGESTION_WEBHOOK_URL = originalUrl;
  }
});
