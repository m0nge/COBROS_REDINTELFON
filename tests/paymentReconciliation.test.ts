import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPreviousInvoiceMonth,
  getSanInvoiceMonthsBeforeMonth,
  hasUnpaidSanInvoiceIssuedInMonth,
  getPromiseReconciliationMonth,
  isPromiseVerificationDue,
  groupPromises,
  summarizeSanPortfolioInvoices,
  verifySanPromiseInvoicesForMonth,
  verifySanInvoicesForMonth,
  verifyDuePromisesForClients,
  runPaymentReconciliation,
} from '../server/paymentReconciliation.ts';

function responseRecorder() {
  return {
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
}

test('moves invoice agenda months across year boundaries', () => {
  assert.equal(getPreviousInvoiceMonth('2026-11'), '2026-10');
  assert.equal(getPreviousInvoiceMonth('2027-01'), '2026-12');
  assert.equal(getPreviousInvoiceMonth('bad-month'), '');
});

test('verifies a payment promise only on the day after its due date', () => {
  assert.equal(isPromiseVerificationDue('2026-11-20', '2026-11-20'), false);
  assert.equal(isPromiseVerificationDue('2026-11-20', '2026-11-21'), true);
  assert.equal(isPromiseVerificationDue('invalid', '2026-11-21'), false);
});

test('requires an unpaid non-void invoice in a prior month', () => {
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-10-30', estado: 'PENDIENTE', valordoc: '100.00' },
    { fechaEmision: '2026-11-02', estado: 'PAGADO', valordoc: '50.00' },
  ], '2026-10'), true);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-11-02', estado: 'PENDIENTE', valordoc: '50.00' },
  ], '2026-10'), false);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-10-02', estado: 'ANULADA', valordoc: '50.00' },
  ], '2026-10'), false);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([], '2026-10'), false);
});

test('excludes clients whose only outstanding invoice is from the current agenda month', () => {
  const invoices = [
    { fechaEmision: '2026-10-30', estado: 'PAGADO', valordoc: '100.00' },
    { fechaEmision: '2026-11-02', estado: 'PENDIENTE', valordoc: '50.00' },
  ];
  const isEligibleForAgendaMonth = (agendaMonth: string) =>
    getSanInvoiceMonthsBeforeMonth(invoices, agendaMonth).some((invoiceMonth) =>
      hasUnpaidSanInvoiceIssuedInMonth(invoices, invoiceMonth) === true
    );

  assert.equal(hasUnpaidSanInvoiceIssuedInMonth(invoices, '2026-10'), false);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth(invoices, '2026-11'), true);
  assert.equal(isEligibleForAgendaMonth('2026-11'), false);
  assert.equal(isEligibleForAgendaMonth('2026-12'), true);
});

test('counts a prior-month partially paid invoice only while a balance remains', () => {
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-10-30', estado: 'PAGO PARCIAL', valordoc: '100.00', pago: '20.00' },
  ], '2026-10'), true);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-10-30', estado: 'PAGO PARCIAL', valordoc: '100.00', pago: '99.98' },
  ], '2026-10'), true);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-10-30', estado: 'PAGO PARCIAL', valordoc: '100.00', pago: '100.00' },
  ], '2026-10'), false);
});

test('counts any non-void invoice from any month before the agenda month', () => {
  assert.deepEqual(getSanInvoiceMonthsBeforeMonth([
    { fechaEmision: '2026-08-30', estado: 'PENDIENTE' },
    { fechaEmision: '2026-10-02', estado: 'PAGADO' },
    { fechaEmision: '2026-11-02', estado: 'PENDIENTE' },
    { fechaEmision: '2026-07-10', estado: 'ANULADA' },
  ], '2026-11'), ['2026-08', '2026-10']);
  assert.deepEqual(getSanInvoiceMonthsBeforeMonth([
    { fechaEmision: '2026-11-02', estado: 'PENDIENTE' },
  ], '2026-11'), []);
  assert.deepEqual(getSanInvoiceMonthsBeforeMonth([
    { fechaEmision: '2026-12-02', estado: 'PENDIENTE' },
  ], '2026-11'), []);
});

test('does not treat incomplete invoice dates or statuses as proof of eligibility', () => {
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { estado: 'PENDIENTE', valordoc: '50.00' },
  ], '2026-10'), null);
  assert.equal(hasUnpaidSanInvoiceIssuedInMonth([
    { fechaEmision: '2026-10-02', valordoc: '50.00' },
  ], '2026-10'), null);
});

test('uses the scheduled operational month before the created month for payment reconciliation', () => {
  assert.equal(getPromiseReconciliationMonth({
    created_at: '2026-11-03T15:18:00.000Z',
    valores_dinamicos: {
      scheduledForDate: '2026-10-31',
      periodMonth: '2026-11',
    },
  }), '2026-10');
});

test('uses the newest promise amount for a client and month instead of adding superseded promises', () => {
  const groups = groupPromises([
    {
      id: 'old',
      cliente_id: 'client-1',
      acuerdo: 'Promesa de Pago',
      monto_comprometido: 100,
      created_at: '2026-11-04T10:00:00.000Z',
      valores_dinamicos: { scheduledForDate: '2026-11-04' },
      clientes: { codigo: 'CL001', pais: 'SV' },
    },
    {
      id: 'new',
      cliente_id: 'client-1',
      acuerdo: 'Promesa de Pago',
      monto_comprometido: 250,
      created_at: '2026-11-05T10:00:00.000Z',
      valores_dinamicos: { scheduledForDate: '2026-11-05' },
      clientes: { codigo: 'CL001', pais: 'SV' },
    },
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].periods.get('2026-11'), 250);
});

test('reconciles only invoices issued in the requested month', () => {
  const result = verifySanInvoicesForMonth([
    { fechaEmision: '2026-11-02', estado: 'PAGADO', valordoc: '$1,234.56' },
    { fechaEmision: '2026-10-30', estado: 'PENDIENTE', valordoc: '250.00' },
  ], '2026-11');

  assert.deepEqual(result, { status: 'paid', amount: 1234.56 });
});

test('treats a fully covered partial-payment invoice as paid', () => {
  const result = verifySanInvoicesForMonth([
    { fechaEmision: '2026-11-02', estado: 'PAGO PARCIAL', valordoc: '100.00', pago: '99.99' },
  ], '2026-11');

  assert.deepEqual(result, { status: 'paid', amount: 100 });
});

test('reports an outstanding current-month invoice as unpaid', () => {
  const result = verifySanInvoicesForMonth([
    { fechaEmision: '2026-11-02', estado: 'PENDIENTE', valordoc: '100.00' },
  ], '2026-11');

  assert.deepEqual(result, { status: 'unpaid', amount: 0 });
});

test('treats a pending current-month invoice with a zero balance as resolved', () => {
  const result = verifySanInvoicesForMonth([
    { fechaEmision: '2026-11-02', estado: 'PENDIENTE', valordoc: '0.00' },
  ], '2026-11');

  assert.deepEqual(result, { status: 'paid', amount: 0 });
});

test('ignores voided invoices and records a valid empty month as zero recovery', () => {
  const result = verifySanInvoicesForMonth([
    { fechaEmision: '2026-11-02', estado: 'ANULADA', valordoc: '100.00' },
  ], '2026-11');

  assert.deepEqual(result, { status: 'paid', amount: 0 });
  assert.deepEqual(verifySanInvoicesForMonth([], '2026-11'), { status: 'paid', amount: 0 });
});

test('does not mark an unknown SAN invoice status as paid', () => {
  const result = verifySanInvoicesForMonth([
    { fechaEmision: '2026-11-02', estado: 'EN PROCESO', valordoc: '100.00' },
  ], '2026-11');

  assert.deepEqual(result, { status: 'unknown', amount: 0 });
});

test('does not mark a promise unpaid for a current-month invoice due next month', () => {
  const invoices = [
    {
      fechaEmision: '2026-11-02',
      fechavence: '2026-12-05',
      estado: 'PENDIENTE',
      valordoc: '100.00',
    },
  ];

  assert.deepEqual(verifySanPromiseInvoicesForMonth(invoices, '2026-10', '2026-11-24'), {
    status: 'not_due',
    amount: 0,
  });
  assert.deepEqual(verifySanPromiseInvoicesForMonth(invoices, '2026-11', '2026-11-24'), {
    status: 'not_due',
    amount: 0,
    availableOn: '2026-12-06',
  });
});

test('marks a promise overdue when another SAN invoice is already past due', () => {
  assert.deepEqual(verifySanPromiseInvoicesForMonth([
    {
      fechaEmision: '2026-10-02',
      fechavence: '2026-11-30',
      estado: 'PENDIENTE',
      valordoc: '100.00',
    },
    {
      fechaEmision: '2026-09-02',
      fechavence: '2026-09-30',
      estado: 'PENDIENTE (MORA)',
      valordoc: '50.00',
    },
  ], '2026-10', '2026-11-26'), {
    status: 'unpaid',
    amount: 0,
  });
});

test('marks an unpaid invoice in the collected month overdue only after its SAN due date', () => {
  const invoice = {
    fechaEmision: '2026-10-02',
    fechavence: '2026-10-31',
    estado: 'PENDIENTE',
    valordoc: '100.00',
  };

  assert.deepEqual(verifySanPromiseInvoicesForMonth([invoice], '2026-10', '2026-10-31'), {
    status: 'unpaid',
    amount: 0,
  });
  assert.deepEqual(verifySanPromiseInvoicesForMonth([invoice], '2026-10', '2026-10-30'), {
    status: 'not_due',
    amount: 0,
    availableOn: '2026-11-01',
  });
});

test('keeps promise verification unknown when a pending invoice has no due date', () => {
  assert.deepEqual(verifySanPromiseInvoicesForMonth([{
    fechaEmision: '2026-10-02',
    estado: 'PENDIENTE',
    valordoc: '100.00',
  }], '2026-10', '2026-11-24'), {
    status: 'unknown',
    amount: 0,
  });
  assert.deepEqual(verifySanPromiseInvoicesForMonth([{
    fechaEmision: '2026-10-02',
    fechavence: '2026-02-31',
    estado: 'PENDIENTE',
    valordoc: '100.00',
  }], '2026-10', '2026-11-24'), {
    status: 'unknown',
    amount: 0,
  });
});

test('verifySanPromiseInvoicesForMonth ignores missing issueDate on unrelated invoices and handles extended SAN statuses', () => {
  assert.deepEqual(verifySanPromiseInvoicesForMonth([
    {
      estado: 'ANULADO',
      valordoc: '50.00',
    },
    {
      fechaEmision: '2026-11-01',
      fechavence: '2026-11-30',
      estado: 'VENCIDO',
      valordoc: '1400.00',
    },
  ], '2026-11', '2026-12-14'), {
    status: 'unpaid',
    amount: 0,
  });
  assert.deepEqual(verifySanPromiseInvoicesForMonth([
    {
      estado: 'PAGADO',
      valordoc: '200.00',
    },
    {
      fechaEmision: '2026-11-01',
      fechavence: '2026-11-30',
      estado: 'PAGADO',
      valordoc: '1400.00',
    },
  ], '2026-11', '2026-12-14'), {
    status: 'paid',
    amount: 1400,
  });
});

test('scheduled reconciliation does not mark a current-month invoice unpaid as a prior-month promise', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSanApiKey = process.env.SAN_API_KEY;
  const originalCronSecret = process.env.CRON_SECRET;
  const currentDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const today = `${currentDate.find((part) => part.type === 'year')?.value}-${currentDate.find((part) => part.type === 'month')?.value}-${currentDate.find((part) => part.type === 'day')?.value}`;
  const month = today.slice(0, 7);
  const [year, monthNumber] = month.split('-').map(Number);
  const nextMonth = `${new Date(Date.UTC(year, monthNumber, 1)).getUTCFullYear()}-${String(new Date(Date.UTC(year, monthNumber, 1)).getUTCMonth() + 1).padStart(2, '0')}`;
  const promiseDate = new Date(Date.parse(`${today}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const writes: URL[] = [];
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.SAN_API_KEY = 'san-test-only';
  process.env.CRON_SECRET = 'cron-test-only';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (String(init?.method || 'GET').toUpperCase() !== 'GET') writes.push(url);
    if (url.pathname.endsWith('/rest/v1/bitacora_gestiones')) {
      return Response.json([{
        id: 'promise-1',
        cliente_id: 'client-1',
        acuerdo: 'Promesa de Pago',
        monto_comprometido: '150.00',
        fecha_limite_pago: promiseDate,
        created_at: new Date(`${today}T12:00:00-06:00`).toISOString(),
        valores_dinamicos: {
          scheduledForDate: `${month}-01`,
          periodMonth: month,
        },
        clientes: { codigo: 'CL001', pais: 'SV' },
      }]);
    }
    if (url.pathname.endsWith('/rest/v1/estado_cartera_mensual')) return Response.json([]);
    if (url.hostname === 'san.red.com.sv') {
      return Response.json([{
        fechaEmision: `${month}-01`,
        fechavence: `${nextMonth}-05`,
        estado: 'PENDIENTE',
        valordoc: '150.00',
      }]);
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  }) as typeof fetch;
  const response = responseRecorder();

  try {
    await runPaymentReconciliation({
      method: 'GET',
      headers: { authorization: 'Bearer cron-test-only' },
      query: {},
      url: '/api/reconcile',
    }, response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.body?.notDue, 1);
    assert.equal(response.body?.notFullyPaid, 0);
    assert.deepEqual(writes, []);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalSanApiKey === undefined) delete process.env.SAN_API_KEY;
    else process.env.SAN_API_KEY = originalSanApiKey;
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
  }
});

test('scheduled reconciliation marks yesterday’s unpaid promise as overdue in SAN', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSanApiKey = process.env.SAN_API_KEY;
  const originalCronSecret = process.env.CRON_SECRET;
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const today = `${dateParts.find((part) => part.type === 'year')?.value}-${dateParts.find((part) => part.type === 'month')?.value}-${dateParts.find((part) => part.type === 'day')?.value}`;
  const todayDate = new Date(`${today}T12:00:00Z`);
  todayDate.setUTCDate(todayDate.getUTCDate() - 1);
  const promiseDate = todayDate.toISOString().slice(0, 10);
  const promiseMonth = today.slice(0, 7);
  const invoiceMonth = getPreviousInvoiceMonth(promiseMonth);
  const olderInvoiceMonth = getPreviousInvoiceMonth(invoiceMonth);
  const futureDueDate = new Date(Date.parse(`${today}T00:00:00Z`) + 5 * 86400000)
    .toISOString()
    .slice(0, 10);
  const writes: Array<{ url: URL; body: Record<string, any> | null }> = [];
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.SAN_API_KEY = 'san-test-only';
  process.env.CRON_SECRET = 'cron-test-only';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      writes.push({
        url,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, any> : null,
      });
    }
    if (url.pathname.endsWith('/rest/v1/bitacora_gestiones') && method === 'GET') {
      return Response.json([{
        id: 'promise-overdue',
        cliente_id: 'client-overdue',
        acuerdo: 'Promesa de Pago',
        monto_comprometido: '38.42',
        fecha_limite_pago: promiseDate,
        created_at: new Date(`${today}T12:00:00-06:00`).toISOString(),
        valores_dinamicos: { scheduledForDate: promiseDate, periodMonth: promiseMonth },
        clientes: { codigo: 'CL-OVERDUE', pais: 'SV' },
      }]);
    }
    if (url.pathname.endsWith('/rest/v1/estado_cartera_mensual') && method === 'GET') {
      return Response.json([]);
    }
    if (url.hostname === 'san.red.com.sv') {
      return Response.json([
        {
          fechaEmision: `${invoiceMonth}-01`,
          fechavence: futureDueDate,
          estado: 'PENDIENTE',
          valordoc: '38.42',
        },
        {
          fechaEmision: `${olderInvoiceMonth}-01`,
          fechavence: `${olderInvoiceMonth}-15`,
          estado: 'PENDIENTE (MORA)',
          valordoc: '50.00',
        },
      ]);
    }
    return Response.json([]);
  }) as typeof fetch;
  const response = responseRecorder();

  try {
    await runPaymentReconciliation({
      method: 'GET',
      headers: { authorization: 'Bearer cron-test-only' },
      query: {},
      url: '/api/reconcile',
    }, response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.body?.checked, 1);
    assert.equal(response.body?.notFullyPaid, 1);
    assert.ok(writes.some(({ url, body }) =>
      url.pathname.endsWith('/rest/v1/bitacora_gestiones')
      && body?.valores_dinamicos?.promiseVerificationStatus === 'unpaid'
      && body?.valores_dinamicos?.promiseVerifiedAt,
    ));
    assert.equal(writes.some(({ url }) =>
      url.pathname.endsWith('/rest/v1/escalaciones_criticas')
    ), false);
    const monthlyWrite = writes.find(({ url }) =>
      url.pathname.endsWith('/rest/v1/estado_cartera_mensual'),
    );
    assert.ok(Array.isArray(monthlyWrite?.body));
    assert.equal(monthlyWrite.body[0]?.estado, 'Pendiente');
    assert.equal(monthlyWrite.body[0]?.codigo_cliente, 'CL-OVERDUE');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalSanApiKey === undefined) delete process.env.SAN_API_KEY;
    else process.env.SAN_API_KEY = originalSanApiKey;
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
  }
});

test('derives total debt and mora from SAN invoice due dates', () => {
  assert.deepEqual(summarizeSanPortfolioInvoices([
    {
      fechaEmision: '2026-11-01',
      fechavence: '2026-10-20',
      estado: 'PENDIENTE',
      valordoc: '100.00',
    },
    {
      fechaEmision: '2026-11-02',
      fechavence: '2026-11-20',
      estado: 'PAGO PARCIAL',
      valordoc: '60.00',
      pago: '10.00',
    },
    {
      fechaEmision: '2026-10-31',
      fechavence: '2026-10-01',
      estado: 'PAGADO',
      valordoc: '50.00',
    },
  ], '2026-11-11'), {
    totalDebt: 150,
    daysArrears: 22,
    moraRange: '0-30',
  });
});

test('does not publish a SAN mora snapshot when an unpaid invoice has no due date', () => {
  assert.equal(summarizeSanPortfolioInvoices([
    { estado: 'PENDIENTE', valordoc: '100.00' },
  ], '2026-11-11'), null);
});

test('reads SAN balances with statuses outside the original list instead of marking the client unverified', () => {
  const snapshot = summarizeSanPortfolioInvoices([
    { estado: 'VENCIDA', valordoc: '$40.00', pago: '0.00', fechaEmision: '2026-09-01', fechavence: '2026-09-30' },
    { estado: 'ABONADA', valordoc: '30.00', pago: '10.00', fechaEmision: '2026-10-01', fechavence: '2026-10-31' },
    { estado: 'PAGADO', valordoc: '25.00', pago: '25.00', fechaEmision: '2026-08-01', fechavence: '2026-08-31' },
  ], '2026-12-01');
  assert.deepEqual(snapshot, { totalDebt: 60, daysArrears: 62, moraRange: '61-90' });
});

test('an invoice without issue date does not stop the month check for other invoices', () => {
  assert.deepEqual(verifySanInvoicesForMonth([
    { estado: 'PENDIENTE', valordoc: '50.00', fechavence: '2026-11-20' },
    { estado: 'PENDIENTE', valordoc: '20.00', fechaEmision: '2026-12-01' },
  ], '2026-12'), { status: 'unpaid', amount: 0 });
});

test('verifyDuePromisesForClients automatically marks expired unpaid promises as unpaid and updates live mora', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSanApiKey = process.env.SAN_API_KEY;
  process.env.SUPABASE_URL = 'https://supabase.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-only';
  process.env.SAN_API_KEY = 'san-key-test-only';

  const writes: Array<{ url: URL; method: string; body: any }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = String(init?.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      writes.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json([]);
    }
    if (url.pathname.endsWith('/rest/v1/bitacora_gestiones')) {
      return Response.json([
        {
          id: 'p-expired-1',
          cliente_id: 'client-1',
          acuerdo: 'Promesa de Pago',
          monto_comprometido: 150,
          fecha_limite_pago: '2026-12-10',
          created_at: '2026-12-07T16:00:00.000Z',
          valores_dinamicos: { scheduledForDate: '2026-12-07', periodMonth: '2026-12' },
          clientes: { codigo: 'CL003580', pais: 'SV' },
        },
        {
          id: 'p-already-verified',
          cliente_id: 'client-2',
          acuerdo: 'Promesa de Pago',
          monto_comprometido: 90,
          fecha_limite_pago: '2026-12-08',
          created_at: '2026-12-04T16:00:00.000Z',
          valores_dinamicos: {
            scheduledForDate: '2026-12-04',
            periodMonth: '2026-12',
            promiseVerificationStatus: 'unpaid',
          },
          clientes: { codigo: 'CL003581', pais: 'SV' },
        },
      ]);
    }
    if (url.hostname.includes('san') || url.pathname.includes('facturas') || url.searchParams.has('codigo')) {
      return Response.json([
        {
          fechaEmision: '2026-11-16',
          fechavence: '2026-11-30',
          estado: 'PENDIENTE',
          valordoc: '150.00',
        },
      ]);
    }
    return Response.json([]);
  }) as typeof fetch;

  try {
    const result = await verifyDuePromisesForClients('SV', ['CL003580', 'CL003581'], '2026-12-11');
    assert.deepEqual(result, { checked: 1, paid: 0, unpaid: 1, unavailable: 0 });
    assert.ok(writes.some(({ url, body }) =>
      url.pathname.endsWith('/rest/v1/bitacora_gestiones')
      && body?.valores_dinamicos?.promiseVerificationStatus === 'unpaid',
    ));
    assert.ok(writes.some(({ url, body }) =>
      url.pathname.endsWith('/rest/v1/clientes')
      && body?.dias_mora === 11
      && body?.total_deuda === 150,
    ));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalSanApiKey === undefined) delete process.env.SAN_API_KEY;
    else process.env.SAN_API_KEY = originalSanApiKey;
  }
});

test('verifyDuePromisesForClients verifies an agent promise even when a newer admin promise for the same client is already verified', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSanApiKey = process.env.SAN_API_KEY;
  process.env.SUPABASE_URL = 'https://supabase.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-only';
  process.env.SAN_API_KEY = 'san-key-test-only';

  const patchedIds: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = String(init?.method || 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname.endsWith('/rest/v1/bitacora_gestiones')) {
      const idFilter = url.searchParams.get('id') || '';
      patchedIds.push(idFilter);
      return Response.json([]);
    }
    if (method !== 'GET') return Response.json([]);
    if (url.pathname.endsWith('/rest/v1/bitacora_gestiones')) {
      return Response.json([
        {
          id: 'admin-promise-newer',
          cliente_id: 'client-isss',
          acuerdo: 'Promesa de Pago',
          monto_comprometido: 7498.6,
          fecha_limite_pago: '2026-12-04',
          created_at: '2026-12-02T22:00:34.000Z',
          valores_dinamicos: {
            scheduledForDate: '2026-12-02',
            periodMonth: '2026-12',
            promiseVerificationStatus: 'unpaid',
          },
          clientes: { codigo: 'CL000106', pais: 'SV' },
        },
        {
          id: 'agent-promise-older',
          cliente_id: 'client-isss',
          acuerdo: 'Negociación de Cuotas',
          monto_comprometido: 1400,
          fecha_limite_pago: '2026-12-04',
          created_at: '2026-12-02T14:51:33.000Z',
          valores_dinamicos: {
            scheduledForDate: '2026-12-02',
            periodMonth: '2026-12',
          },
          clientes: { codigo: 'CL000106', pais: 'SV' },
        },
      ]);
    }
    if (url.hostname.includes('san') || url.pathname.includes('facturas') || url.searchParams.has('codigo')) {
      return Response.json([
        {
          fechaEmision: '2026-11-01',
          fechavence: '2026-11-15',
          estado: 'PENDIENTE',
          valordoc: '8998.32',
        },
      ]);
    }
    return Response.json([]);
  }) as typeof fetch;

  try {
    const result = await verifyDuePromisesForClients('SV', ['CL000106'], '2026-12-14');
    assert.deepEqual(result, { checked: 1, paid: 0, unpaid: 1, unavailable: 0 });
    assert.deepEqual(patchedIds, ['eq.agent-promise-older']);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
    if (originalSanApiKey === undefined) delete process.env.SAN_API_KEY;
    else process.env.SAN_API_KEY = originalSanApiKey;
  }
});
