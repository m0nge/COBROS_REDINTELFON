import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearSapInactivePortfolioCache,
  applyAuthoritativeSapInactiveOwners,
  filterInactiveCandidatesForAgent,
  parseInactiveSapPayload,
  preferLatestInactiveHistoryOwners,
  selectInactiveFillerClients,
  sortInactiveFillersByLowestMora,
} from '../server/sapInactivePortfolio.ts';
import {
  buildLatestExplicitRescheduleDates,
  buildPromiseUnavailableCodes,
} from '../src/utils/dailyAgenda.ts';
import { restoreDailyAgendaSlotsFromSnapshot } from '../src/utils/dailyAgendaView.ts';
import { mergeDailyReportRows } from '../shared/dailyManagementReport.ts';

test('parseInactiveSapPayload normalizes CardCode, CardName, and INACTIVO status for SV and GT', () => {
  const parsed = parseInactiveSapPayload([
    {
      CardCode: 'CL000005',
      CardName: 'COMPANIA DE TELECOMUNICACIONES DE EL SALVADOR, S.A. DE C.V.',
      estado: 'INACTIVO',
    },
    {
      CardCode: 'cl000005',
      CardName: 'DUPLICATE',
      estado: 'INACTIVO',
    },
    {
      CardCode: 'CL000009',
      CardName: 'SERTRACEN S.A. DE C.V',
      estado: 'INACTIVO',
    },
  ], 'SV');

  assert.deepEqual(parsed, [
    {
      code: 'CL000005',
      name: 'COMPANIA DE TELECOMUNICACIONES DE EL SALVADOR, S.A. DE C.V.',
      status: 'Inactivo',
      country: 'SV',
    },
    {
      code: 'CL000009',
      name: 'SERTRACEN S.A. DE C.V',
      status: 'Inactivo',
      country: 'SV',
    },
  ]);
});

test('parseInactiveSapPayload reads the official cobro owner field from SAP', () => {
  const parsed = parseInactiveSapPayload([{
    CardCode: 'CL000005',
    CardName: 'CLIENTE INACTIVO',
    cobro: 'MIRNA DALILA CASTILLO',
  }], 'SV');

  assert.equal(parsed[0]?.gestor, 'MIRNA DALILA CASTILLO');
});

test('sortInactiveFillersByLowestMora picks 30-day mora before 365-day mora and excludes 0-day current clients', () => {
  const sorted = sortInactiveFillersByLowestMora([
    { code: 'CL-OLD', daysArrears: 365, totalDebt: 5000, debtVerified: true },
    { code: 'CL-CURRENT', daysArrears: 0, totalDebt: 300, debtVerified: true },
    { code: 'CL-RECENT', daysArrears: 30, totalDebt: 400, debtVerified: true },
    { code: 'CL-MID', daysArrears: 90, totalDebt: 1200, debtVerified: true },
    { code: 'CL-UNVERIFIED', daysArrears: 15, totalDebt: 200, debtVerified: false },
  ]);

  assert.deepEqual(
    sorted.map((client) => client.code),
    ['CL-RECENT', 'CL-MID', 'CL-OLD'],
  );
});

test('buildLatestExplicitRescheduleDates honors reprogrammed records even when countable is false and clamps to next business day', () => {
  const dates = buildLatestExplicitRescheduleDates([
    {
      clientCode: 'CL-ISSS',
      status: 'Reprogramado',
      rescheduleDate: '2026-12-11',
      timestamp: '2026-12-08T16:00:00.000Z',
      countable: false,
    },
  ], '2026-12');

  assert.equal(dates.get('CL-ISSS'), '2026-12-09');
});

test('a newer non-countable reprogrammed record supersedes an older unverified promise in buildPromiseUnavailableCodes', () => {
  const unavailable = buildPromiseUnavailableCodes([
    {
      clientCode: 'CL-ISSS',
      agreement: 'Promesa de Pago',
      assignedDate: '2026-12-03',
      deadlineDate: '2026-12-09',
      promiseVerificationStatus: '',
      timestamp: '2026-12-03T15:00:00.000Z',
      countable: true,
    },
    {
      clientCode: 'CL-ISSS',
      status: 'Reprogramado',
      rescheduleDate: '2026-12-11',
      timestamp: '2026-12-09T15:00:00.000Z',
      countable: false,
    },
  ], '2026-12-14');

  assert.equal(unavailable.has('CL-ISSS'), false);
});

test('restoreDailyAgendaSlotsFromSnapshot preserves Inactivo status on inactive fillers and prioritizes active planned slots over unmanaged inactive fillers', () => {
  const restored = restoreDailyAgendaSlotsFromSnapshot(
    [
      {
        turnNumber: 1,
        clientCode: 'CL-ACTIVE-1',
        clientName: 'Cliente Activo 1',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 45,
        comment: '',
        callRoundLabel: '1ª Llamada',
        balance: 500,
      },
      {
        turnNumber: 2,
        clientCode: 'CL-INACT-1',
        clientName: 'Cliente Inactivo 1',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 365,
        comment: '',
        callRoundLabel: 'Cartera inactiva (menor mora)',
        balance: 900,
      },
      {
        turnNumber: 3,
        clientCode: 'CL-INACT-2',
        clientName: 'Cliente Inactivo 2',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 365,
        comment: '',
        callRoundLabel: 'Cartera inactiva (menor mora)',
        balance: 800,
      },
    ],
    [
      {
        client: {
          code: 'CL-ISSS',
          name: 'SEGURO SOCIAL',
          country: 'SV',
          totalDebt: 1500,
          debtVerified: true,
          daysArrears: 60,
          moraRange: '31-60',
          state: 'Pendiente',
          priority: 'Media',
          invoiceDate: '',
          dueDate: '',
        },
        scheduledDay: 14,
        callRound: 2,
        callRoundLabel: 'Reprogramación programada',
        turnNumber: 1,
        timeSlot: '08:00 AM',
      },
    ],
    [],
    14,
    'SV',
    { target: 3, completeToTarget: true },
  );

  assert.deepEqual(
    restored.map((slot) => slot.client.code),
    ['CL-ACTIVE-1', 'CL-ISSS', 'CL-INACT-1'],
  );
  assert.equal(restored[1].client.isInactive, undefined);
  assert.equal(restored[2].client.isInactive, true);
  assert.equal(restored[2].client.status, 'Inactivo');
});

test('a future daily agenda fills the remaining target with lowest-mora inactive clients after active slots', () => {
  const makeClient = (code: string, daysArrears: number, inactive = false) => ({
    code,
    name: code,
    country: 'SV' as const,
    totalDebt: 500,
    debtVerified: true,
    daysArrears,
    moraRange: '0-30' as const,
    state: 'Pendiente' as const,
    priority: 'Normal' as const,
    invoiceDate: '',
    dueDate: '',
    ...(inactive ? { isInactive: true, status: 'Inactivo', estatus: 'Inactivo' } : {}),
  });
  const activeSlots = Array.from({ length: 12 }, (_, index) => ({
    client: makeClient(`ACTIVE-${index + 1}`, 20 + index),
    scheduledDay: 15,
    callRound: 1,
    callRoundLabel: index === 0 ? 'Reprogramación programada' : '1ª Llamada',
    turnNumber: index + 1,
    timeSlot: '08:00 AM',
  }));
  const inactiveSlots = Array.from({ length: 35 }, (_, index) => ({
    client: makeClient(`INACTIVE-${index + 1}`, 35 - index, true),
    scheduledDay: 15,
    callRound: 1,
    callRoundLabel: 'Cartera inactiva (menor mora)',
    turnNumber: index + 13,
    timeSlot: '08:00 AM',
  }));

  const restored = restoreDailyAgendaSlotsFromSnapshot(
    [],
    [...activeSlots, ...inactiveSlots],
    [],
    15,
    'SV',
    { target: 40, completeToTarget: true },
  );

  assert.equal(restored.length, 40);
  assert.deepEqual(
    restored.slice(0, 12).map((slot) => slot.client.code),
    activeSlots.map((slot) => slot.client.code),
  );
  assert.deepEqual(
    restored.slice(12).map((slot) => slot.client.daysArrears),
    Array.from({ length: 28 }, (_, index) => index + 1),
  );
  assert.ok(restored.slice(12).every((slot) => slot.client.isInactive === true));
});

test('mergeDailyReportRows prioritizes incoming active rows over unmanaged inactive filler rows', () => {
  const merged = mergeDailyReportRows(
    [
      {
        turnNumber: 1,
        clientCode: 'CL-ACTIVE-1',
        clientName: 'Activo 1',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 30,
        comment: '',
        callRoundLabel: '1ª Llamada',
      },
      {
        turnNumber: 2,
        clientCode: 'CL-INACT-1',
        clientName: 'Inactivo 1',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 365,
        comment: '',
        callRoundLabel: 'Cartera inactiva (menor mora)',
      },
    ],
    [
      {
        turnNumber: 1,
        clientCode: 'CL-ISSS',
        clientName: 'SEGURO SOCIAL',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 45,
        comment: '',
        callRoundLabel: 'Reprogramación programada',
      },
    ],
    2,
  );

  assert.deepEqual(
    merged.map((row) => row.clientCode),
    ['CL-ACTIVE-1', 'CL-ISSS'],
  );
});

test('buildLatestExplicitRescheduleDates recognizes valid rescheduleDate even when status is No Contactado and clamps to next business day', () => {
  const dates = buildLatestExplicitRescheduleDates([
    {
      clientCode: 'CL-ISSS',
      status: 'No Contactado',
      rescheduleDate: '2026-12-11',
      timestamp: '2026-12-08T16:00:00.000Z',
      countable: false,
    },
  ], '2026-12');

  assert.equal(dates.get('CL-ISSS'), '2026-12-09');
});

test('restoreDailyAgendaSlotsFromSnapshot and mergeDailyReportRows replace unmanaged 365-day inactive fillers with lower-mora inactive fillers', () => {
  const restored = restoreDailyAgendaSlotsFromSnapshot(
    [
      {
        turnNumber: 1,
        clientCode: 'CL-ACTIVE-1',
        clientName: 'Activo 1',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 45,
        comment: '',
        callRoundLabel: '1ª Llamada',
        balance: 500,
      },
      {
        turnNumber: 2,
        clientCode: 'CL-OLD-365',
        clientName: 'Inactivo Viejo 365',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 365,
        comment: '',
        callRoundLabel: 'Cartera inactiva (menor mora)',
        balance: 1500,
      },
    ],
    [
      {
        client: {
          code: 'CL-LOW-30',
          name: 'Inactivo Reciente 30',
          country: 'SV',
          totalDebt: 400,
          debtVerified: true,
          daysArrears: 30,
          moraRange: '0-30',
          state: 'Pendiente',
          isInactive: true,
          status: 'Inactivo',
          priority: 'Normal',
          invoiceDate: '',
          dueDate: '',
        },
        scheduledDay: 14,
        callRound: 1,
        callRoundLabel: 'Cartera inactiva (menor mora)',
        turnNumber: 2,
        timeSlot: '08:30 AM',
      },
    ],
    [],
    14,
    'SV',
    { target: 2, completeToTarget: true },
  );

  assert.deepEqual(
    restored.map((slot) => slot.client.code),
    ['CL-ACTIVE-1', 'CL-LOW-30'],
  );
  assert.equal(restored[1].client.isInactive, true);

  const merged = mergeDailyReportRows(
    [
      {
        turnNumber: 1,
        clientCode: 'CL-ACTIVE-1',
        clientName: 'Activo 1',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 45,
        comment: '',
        callRoundLabel: '1ª Llamada',
      },
      {
        turnNumber: 2,
        clientCode: 'CL-OLD-365',
        clientName: 'Inactivo Viejo 365',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 365,
        comment: '',
        callRoundLabel: 'Cartera inactiva (menor mora)',
      },
    ],
    [
      {
        turnNumber: 2,
        clientCode: 'CL-LOW-30',
        clientName: 'Inactivo Reciente 30',
        classification: 'unmanaged',
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        daysArrears: 30,
        comment: '',
        callRoundLabel: 'Cartera inactiva (menor mora)',
      },
    ],
    2,
  );

  assert.deepEqual(
    merged.map((row) => row.clientCode),
    ['CL-ACTIVE-1', 'CL-LOW-30'],
  );
});

test('filterInactiveCandidatesForAgent only returns inactive clients with a unique matching owner', () => {
  const candidates = [
    { code: 'CL003479', name: 'GEOVANY', status: 'Inactivo' as const, country: 'SV' as const },
    { code: 'CL003415', name: 'CLIENTE NELSON', status: 'Inactivo' as const, country: 'SV' as const },
    { code: 'CL003999', name: 'CLIENTE MIRNA', status: 'Inactivo' as const, country: 'SV' as const },
    { code: 'CL004000', name: 'SIN ASIGNAR', status: 'Inactivo' as const, country: 'SV' as const },
  ];
  const owners = new Map<string, Set<string>>([
    ['CL003479', new Set(['agent-nelson'])],
    ['CL003415', new Set(['agent-nelson'])],
    ['CL003999', new Set(['agent-mirna'])],
  ]);

  const filtered = filterInactiveCandidatesForAgent(candidates, owners, 'agent-mirna');
  assert.deepEqual(
    filtered.allowedCandidates.map((c) => c.code),
    ['CL003999'],
  );
  assert.deepEqual([...filtered.ownedByRequestingAgentCodes], ['CL003999']);
  assert.deepEqual(filtered.blockedOwnerCodes, ['CL003479', 'CL003415', 'CL004000']);
});

test('latest active-agent management overrides stale inactive ownership and blocks conflicts', () => {
  const owners = new Map<string, Set<string>>([
    ['CL-NELSON', new Set(['agent-mirna'])],
    ['CL-HECTOR', new Set(['agent-nelson'])],
    ['CL-CONFLICT', new Set(['agent-mirna', 'agent-nelson'])],
  ]);
  const inactiveCodes = new Set(['CL-NELSON', 'CL-HECTOR', 'CL-CONFLICT']);
  const activeAgentIds = new Set(['agent-mirna', 'agent-nelson']);
  const newestRows = [
    { agente_id: 'agent-nelson', clientes: { codigo: 'CL-NELSON' } },
    { agente_id: 'agent-mirna', clientes: { codigo: 'CL-HECTOR' } },
  ];
  const olderRows = [
    { agente_id: 'agent-mirna', clientes: { codigo: 'CL-NELSON' } },
    { agente_id: 'agent-nelson', clientes: { codigo: 'CL-HECTOR' } },
  ];
  const resolvedCodes = new Set<string>();

  preferLatestInactiveHistoryOwners(owners, newestRows, inactiveCodes, activeAgentIds, resolvedCodes);
  preferLatestInactiveHistoryOwners(owners, olderRows, inactiveCodes, activeAgentIds, resolvedCodes);

  const candidates = [...inactiveCodes].map((code) => ({
    code,
    name: code,
    status: 'Inactivo' as const,
    country: 'SV' as const,
  }));
  const forMirna = filterInactiveCandidatesForAgent(candidates, owners, 'agent-mirna');
  const forNelson = filterInactiveCandidatesForAgent(candidates, owners, 'agent-nelson');

  assert.deepEqual(forMirna.allowedCandidates.map((client) => client.code), ['CL-HECTOR']);
  assert.deepEqual(forNelson.allowedCandidates.map((client) => client.code), ['CL-NELSON']);
  assert.deepEqual(forMirna.blockedOwnerCodes, ['CL-NELSON', 'CL-CONFLICT']);
  assert.deepEqual(forNelson.blockedOwnerCodes, ['CL-HECTOR', 'CL-CONFLICT']);
});

test('official inactive SAP owners override stale assignments and management history', () => {
  const clients = parseInactiveSapPayload([
    { CardCode: 'CL-MIRNA', CardName: 'CLIENTE MIRNA', cobro: 'MIRNA DALILA CASTILLO' },
    { CardCode: 'CL-NELSON', CardName: 'CLIENTE NELSON', cobro: 'NELSON BARAHONA' },
    { CardCode: 'CL-UNKNOWN', CardName: 'CLIENTE SIN DUEÑO', cobro: 'GESTOR DESCONOCIDO' },
  ], 'SV');
  const owners = new Map<string, Set<string>>([
    ['CL-MIRNA', new Set(['agent-nelson'])],
    ['CL-NELSON', new Set(['agent-mirna'])],
    ['CL-UNKNOWN', new Set(['agent-mirna'])],
  ]);
  const agents = [
    { id: 'agent-mirna', nombre: 'Mirna Dalila Castillo', email: 'mdcastillo@red.com.sv', pais: 'SV', rol: 'agente', estado: 'activo' },
    { id: 'agent-nelson', nombre: 'Nelson Barahona', email: 'nbarahona@red.com.sv', pais: 'SV', rol: 'agente', estado: 'activo' },
  ];

  const authoritativeCodes = applyAuthoritativeSapInactiveOwners(owners, clients, agents, 'SV');
  preferLatestInactiveHistoryOwners(
    owners,
    [
      { agente_id: 'agent-nelson', clientes: { codigo: 'CL-MIRNA' } },
      { agente_id: 'agent-mirna', clientes: { codigo: 'CL-NELSON' } },
    ],
    new Set(clients.map((client) => client.code)),
    new Set(agents.map((agent) => agent.id)),
    authoritativeCodes,
  );

  assert.deepEqual([...owners.get('CL-MIRNA') || []], ['agent-mirna']);
  assert.deepEqual([...owners.get('CL-NELSON') || []], ['agent-nelson']);
  assert.deepEqual([...owners.get('CL-UNKNOWN') || []], []);
  assert.deepEqual(
    filterInactiveCandidatesForAgent(clients, owners, 'agent-mirna').allowedCandidates.map((client) => client.code),
    ['CL-MIRNA'],
  );
  assert.deepEqual(
    filterInactiveCandidatesForAgent(clients, owners, 'agent-nelson').allowedCandidates.map((client) => client.code),
    ['CL-NELSON'],
  );
});

test('inactive filler selection returns while SAN verification runs and exposes completed results on retry', async () => {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const country = 'GT';
  const codes = Array.from({ length: 5 }, (_, index) => `INACTIVE-TEST-${index + 1}`);
  let cachedRows: Array<Record<string, unknown>> = [];
  const asOfDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const dueDate = new Date(Date.parse(`${asOfDate}T00:00:00Z`) - 86400000)
    .toISOString()
    .slice(0, 10);

  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  clearSapInactivePortfolioCache(country);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method || 'GET').toUpperCase();
    if (url.hostname === 'sapapi.red.com.sv') {
      return Response.json(codes.map((CardCode) => ({
        CardCode,
        CardName: CardCode,
      })));
    }
    if (url.hostname === 'supabase.example.invalid' && url.pathname.endsWith('/rest/v1/clientes')) {
      if (method === 'POST') {
        const upserts = JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>;
        cachedRows = [...cachedRows, ...upserts];
        return new Response(null, { status: 204 });
      }
      return Response.json(cachedRows);
    }
    if (url.hostname === 'san.red.com.sv') {
      return Response.json([{
        fechaEmision: dueDate,
        fechavence: dueDate,
        estado: 'PENDIENTE',
        valordoc: '100.00',
      }]);
    }
    throw new Error(`Unexpected request to ${url.hostname}${url.pathname}`);
  }) as typeof fetch;

  try {
    const initial = await selectInactiveFillerClients(country, 2);
    assert.deepEqual(initial.clients, []);
    assert.equal(initial.scanPending, true);
    assert.equal(initial.eligibleOwnerCount, codes.length);
    assert.equal(initial.candidateCount, codes.length);

    let completed = initial;
    const deadline = Date.now() + 2000;
    while (completed.scanPending && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      completed = await selectInactiveFillerClients(country, 2);
    }

    assert.equal(completed.scanPending, false);
    assert.equal(completed.clients.length, 2);
    assert.equal(completed.clients.every((client) => client.debtVerified), true);
  } finally {
    clearSapInactivePortfolioCache(country);
    globalThis.fetch = originalFetch;
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
  }
});
