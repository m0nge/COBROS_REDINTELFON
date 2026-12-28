import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client, GestionAuditRecord } from '../src/types.ts';
import type { ScheduledCallSlot } from '../src/utils/moraLogic.ts';
import { isPersistedManagement } from '../src/utils/gestionDates.ts';
import {
  buildAssignedAgendaLookup,
  buildDailyAgendaDisplaySlots,
  getPersistedManagementsForDate,
  getDailyAgendaDisplayCounts,
  getDailyAgendaManagementBreakdown,
  getManagementCompliancePercent,
  restoreDailyAgendaSlotsFromSnapshot,
} from '../src/utils/dailyAgendaView.ts';
import {
  buildLatestExplicitRescheduleDates,
  preserveCompletedDailySlots,
} from '../src/utils/dailyAgenda.ts';
import { buildDailyAgendaReportRows, createDailyAgendaPrintHtml } from '../src/utils/dailyAgendaReport.ts';

function makeClient(code: string): Client {
  return {
    code,
    name: `Cliente ${code}`,
    country: 'SV',
    totalDebt: 100,
    debtVerified: true,
    daysArrears: 5,
    moraRange: '0-30',
    state: 'Pendiente',
    priority: 'Normal',
    invoiceDate: '',
    dueDate: '',
  };
}

function makeRecord(clientCode: string, timestamp: string, extra: Partial<GestionAuditRecord> = {}): GestionAuditRecord {
  return {
    id: `audit-${clientCode}-${timestamp}`,
    timestamp,
    date: '04 nov. 2026',
    scheduledForDate: '2026-11-04',
    time: timestamp.slice(11, 19),
    agentId: 'agent-1',
    agentName: 'Mirna',
    clientCode,
    clientName: `Cliente ${clientCode}`,
    country: 'SV',
    channel: 'Llamada',
    contactSuccess: 'Sí',
    agreement: 'Promesa de Pago',
    observations: 'Confirmó pago.',
    aiVerdict: 'Válida',
    dynamicValues: {},
    ...extra,
  };
}

function makeSlot(client: Client, turnNumber: number): ScheduledCallSlot {
  const callRound = 1;
  const callRoundLabel = '1ª Llamada';
  return {
    client: {
      ...client,
      scheduledDay: 4,
      callRound,
      callRoundLabel,
    },
    scheduledDay: 4,
    callRound,
    callRoundLabel,
    turnNumber,
    timeSlot: '09:00 AM',
  };
}

test('keeps managed rows in their assigned order within the 40-call day', () => {
  const allClients = Array.from({ length: 40 }, (_, index) => makeClient(`CL${index + 1}`));
  const completedRecords = [
    makeRecord('CL1', '2026-11-04T14:00:00.000Z'),
    makeRecord('CL2', '2026-11-04T14:15:00.000Z'),
  ];
  const pendingSlots = allClients.map((client, index) => makeSlot(client, index + 1));

  const displayed = buildDailyAgendaDisplaySlots(pendingSlots, completedRecords, allClients, 4);

  assert.equal(displayed.length, 40);
  assert.equal(displayed.filter((slot) => slot.management).length, 2);
  assert.equal(displayed.filter((slot) => !slot.management).length, 38);
  assert.deepEqual(new Set(displayed.map((slot) => slot.client.code)).size, 40);
  assert.equal(displayed[0].management?.clientCode, 'CL1');
  assert.equal(displayed[1].management?.clientCode, 'CL2');
  assert.deepEqual(displayed.slice(0, 5).map((slot) => slot.client.code), [
    'CL1',
    'CL2',
    'CL3',
    'CL4',
    'CL5',
  ]);
  assert.equal(displayed[0].turnNumber, 1);
  assert.equal(displayed[1].turnNumber, 2);
  assert.equal(displayed[0].client.scheduledDay, 4);
});

test('counts an early management on its originally assigned agenda day', () => {
  const assignedClients = Array.from({ length: 40 }, (_, index) => makeClient(`CL${index + 1}`));
  const completedRecords = [1, 2, 3, 4].map((index) =>
    makeRecord(`CL${index}`, `2026-12-07T22:${String(39 + index).padStart(2, '0')}:33.619Z`, {
      scheduledForDate: '2026-12-08',
      dynamicValues: { estado: 'Reprogramado', rescheduleDate: '2026-12-08' },
    })
  );

  const managementsOnCreationDay = getPersistedManagementsForDate(
    completedRecords,
    '2026-12-07',
  );
  const managementsOnAssignedDay = getPersistedManagementsForDate(
    completedRecords,
    '2026-12-08',
  );
  const displayed = buildDailyAgendaDisplaySlots(
    assignedClients.map((client, index) => makeSlot(client, index + 1)),
    managementsOnAssignedDay,
    assignedClients,
    8,
  );

  assert.equal(managementsOnCreationDay.length, 0);
  assert.equal(managementsOnAssignedDay.length, 4);
  assert.equal(displayed.filter((slot) => slot.management).length, 4);
  assert.deepEqual(getDailyAgendaManagementBreakdown(displayed), {
    assigned: 40,
    valid: 0,
    notValid: 4,
    notManaged: 36,
  });
});

test('uses the saved daily assignment snapshot for the selected calendar count', () => {
  const clients = Array.from({ length: 40 }, (_, index) => ({
    ...makeClient(`CL${index + 1}`),
    daysArrears: index + 1,
  }));
  const rows = clients.slice(0, 37).map((client, index) => ({
    turnNumber: index + 1,
    clientCode: client.code,
    clientName: client.name,
    classification: 'unmanaged' as const,
    managementType: '',
    channel: '',
    promiseDate: '',
    amount: null,
    daysArrears: client.daysArrears,
    comment: '',
    balance: client.totalDebt,
  }));
  const restored = restoreDailyAgendaSlotsFromSnapshot(
    rows,
    clients.map((client, index) => makeSlot(client, index + 1)),
    clients,
    7,
    'SV',
    { target: 40, completeToTarget: true },
  );

  assert.equal(restored.length, 40);
  assert.deepEqual(restored.slice(37).map((slot) => slot.client.code), [
    'CL38',
    'CL39',
    'CL40',
  ]);
});

test('out-of-agenda managements remain visible without counting toward the 40 assignments', () => {
  const assignedClients = Array.from({ length: 40 }, (_, index) => makeClient(`CL${index + 1}`));
  const currentClient = { ...makeClient('CURRENT'), daysArrears: 0 };
  const records = [
    makeRecord('CL1', '2026-11-04T14:00:00.000Z'),
    makeRecord('CURRENT', '2026-11-04T14:15:00.000Z'),
  ];
  const displayed = buildDailyAgendaDisplaySlots(
    assignedClients.map((client, index) => makeSlot(client, index + 1)),
    records,
    [...assignedClients, currentClient],
    4,
  );
  const outside = displayed.find((slot) => slot.client.code === 'CURRENT');

  assert.equal(displayed.length, 41);
  assert.equal(outside?.outsideAgenda, true);
  assert.deepEqual(getDailyAgendaDisplayCounts(displayed), {
    managedCount: 1,
    pendingCount: 39,
  });
  assert.deepEqual(getDailyAgendaManagementBreakdown(displayed), {
    assigned: 40,
    valid: 0,
    notValid: 1,
    notManaged: 39,
  });
});

test('an escalated client stays assigned and counts as managed but not valid', () => {
  const client = makeClient('ESCALATED');
  const escalation = makeRecord('ESCALATED', '2026-11-04T14:00:00.000Z', {
    status: 'Escalado',
    agreement: 'Escalado',
    contactSuccess: '',
    observations: 'Requiere seguimiento administrativo.',
    aiVerdict: 'Inválida',
    dynamicValues: {
      source: 'agent_escalation',
      estado: 'Escalado',
      escalationReason: 'Requiere seguimiento administrativo.',
    },
  });
  const displayed = buildDailyAgendaDisplaySlots([makeSlot(client, 1)], [escalation], [client], 4);

  assert.equal(displayed.length, 1);
  assert.equal(displayed[0].client.code, 'ESCALATED');
  assert.equal(displayed[0].management?.status, 'Escalado');
  assert.deepEqual(getDailyAgendaDisplayCounts(displayed), {
    managedCount: 1,
    pendingCount: 0,
  });
  assert.deepEqual(getDailyAgendaManagementBreakdown(displayed), {
    assigned: 1,
    valid: 0,
    notValid: 1,
    notManaged: 0,
  });
  const reportRows = buildDailyAgendaReportRows(displayed, 'El Salvador');
  assert.equal(reportRows[0].Estado, 'Escalado');
  assert.equal(reportRows[0].Clasificación, 'No válida · escalado');
  assert.equal(reportRows[0].Observaciones, 'Requiere seguimiento administrativo.');
});

test('keeps the assigned list and turn order when an unconfirmed save is absent from the ledger', () => {
  const clients = [makeClient('ORIGINAL-A'), makeClient('ORIGINAL-B'), makeClient('NEW-CANDIDATE')];
  const rows = clients.slice(0, 2).map((client, index) => ({
    turnNumber: index + 1,
    clientCode: client.code,
    clientName: client.name,
    classification: 'unmanaged' as const,
    managementType: '',
    channel: '',
    promiseDate: '',
    amount: null,
    daysArrears: 30,
    comment: '',
    balance: 100,
  }));
  const changedPlan = [makeSlot(clients[2], 1), makeSlot(clients[1], 2)];
  const restored = restoreDailyAgendaSlotsFromSnapshot(
    rows, changedPlan, clients, 4, 'SV', { target: 2, completeToTarget: true },
  );
  const displayed = buildDailyAgendaDisplaySlots(restored, [], clients, 4);

  assert.deepEqual(displayed.map((slot) => slot.client.code), ['ORIGINAL-A', 'ORIGINAL-B']);
  assert.ok(displayed.every((slot) => !slot.management));
});

test('removes managed current clients from restored assignments but keeps them available as outside work', () => {
  const eligibleClients = Array.from({ length: 40 }, (_, index) => ({
    ...makeClient(`MORA${String(index + 1).padStart(2, '0')}`),
    daysArrears: index + 1,
  }));
  const currentClient = { ...makeClient('CURRENT'), daysArrears: 0 };
  const rows = [
    {
      turnNumber: 1,
      clientCode: currentClient.code,
      clientName: currentClient.name,
      classification: 'valid' as const,
      managementType: 'Promesa de Pago',
      channel: 'WhatsApp',
      promiseDate: '',
      amount: null,
      daysArrears: 0,
      comment: '',
      balance: currentClient.totalDebt,
    },
    ...eligibleClients.slice(0, 39).map((client, index) => ({
      turnNumber: index + 2,
      clientCode: client.code,
      clientName: client.name,
      classification: 'unmanaged' as const,
      managementType: '',
      channel: '',
      promiseDate: '',
      amount: null,
      daysArrears: client.daysArrears,
      comment: '',
      balance: client.totalDebt,
    })),
  ];
  const restored = restoreDailyAgendaSlotsFromSnapshot(
    rows,
    eligibleClients.map((client, index) => makeSlot(client, index + 1)),
    [...eligibleClients, currentClient],
    4,
    'SV',
    { target: 40, completeToTarget: true },
  );
  const displayed = buildDailyAgendaDisplaySlots(
    restored,
    [makeRecord('CURRENT', '2026-11-04T14:15:00.000Z')],
    [...eligibleClients, currentClient],
    4,
  );

  assert.equal(restored.length, 40);
  assert.ok(restored.every((slot) => slot.client.daysArrears > 0));
  assert.equal(displayed.find((slot) => slot.client.code === 'CURRENT')?.outsideAgenda, true);
  assert.equal(getDailyAgendaManagementBreakdown(displayed).assigned, 40);
});

test('repairs current snapshots to 40 while leaving past snapshots unchanged', () => {
  const eligibleClients = Array.from({ length: 40 }, (_, index) => ({
    ...makeClient(`MORA${String(index + 1).padStart(2, '0')}`),
    daysArrears: index + 1,
  }));
  const plannedSlots = eligibleClients.map((client, index) => makeSlot(client, index + 1));
  const snapshotRows = [
    {
      turnNumber: 1,
      clientCode: 'CURRENT',
      clientName: 'Cliente al día',
      classification: 'unmanaged' as const,
      managementType: '',
      channel: '',
      promiseDate: '',
      amount: null,
      daysArrears: 0,
      comment: '',
      balance: 40,
    },
    ...eligibleClients.slice(0, 38).map((client, index) => ({
      turnNumber: index + 2,
      clientCode: client.code,
      clientName: client.name,
      classification: 'unmanaged' as const,
      managementType: '',
      channel: '',
      promiseDate: '',
      amount: null,
      daysArrears: client.daysArrears,
      comment: '',
      balance: client.totalDebt,
    })),
  ];

  const repairedToday = restoreDailyAgendaSlotsFromSnapshot(
    snapshotRows,
    plannedSlots,
    eligibleClients,
    4,
    'SV',
    { target: 40, completeToTarget: true },
  );
  assert.equal(repairedToday.length, 40);
  assert.equal(new Set(repairedToday.map((slot) => slot.client.code)).size, 40);
  assert.ok(repairedToday.every((slot) => slot.client.daysArrears > 0));
  assert.equal(repairedToday[0].client.code, 'MORA01');

  const historical = restoreDailyAgendaSlotsFromSnapshot(
    snapshotRows,
    plannedSlots,
    eligibleClients,
    4,
    'SV',
  );
  assert.equal(historical.length, 38);
  assert.equal(historical[0].client.code, 'MORA01');
});

test('caps a previously saved historical agenda snapshot at the 40-client quota', () => {
  const clients = Array.from({ length: 44 }, (_, index) =>
    makeClient(`CL${String(index + 1).padStart(6, '0')}`),
  );
  const rows = clients.map((client, index) => ({
    turnNumber: index + 1,
    clientCode: client.code,
    clientName: client.name,
    classification: 'unmanaged' as const,
    managementType: '',
    channel: '',
    promiseDate: '',
    amount: null,
    daysArrears: client.daysArrears,
    comment: '',
    balance: client.totalDebt,
  }));
  const restored = restoreDailyAgendaSlotsFromSnapshot(
    rows,
    clients.slice(0, 40).map((client, index) => makeSlot(client, index + 1)),
    clients,
    7,
    'SV',
    { target: 40 },
  );

  assert.equal(restored.length, 40);
  assert.equal(new Set(restored.map((slot) => slot.client.code)).size, 40);
  assert.equal(restored[39].client.code, 'CL000040');
});

test('keeps a PBX management on its saved day and schedules its reschedule separately', () => {
  const client = makeClient('CL1');
  const record = makeRecord('CL1', '2026-11-04T16:00:00.000Z', {
    scheduledForDate: '2026-11-04',
    status: 'Reprogramado',
    dynamicValues: {
      estado: 'Reprogramado',
      rescheduleDate: '2026-11-05',
      pbxCall: { date: '2026-11-03' },
    },
  });

  const today = buildDailyAgendaDisplaySlots(
    [makeSlot(client, 1)],
    [record],
    [client],
    4,
  );
  assert.equal(today[0].management?.scheduledForDate, '2026-11-04');
  assert.deepEqual(getDailyAgendaDisplayCounts(today), {
    managedCount: 1,
    pendingCount: 0,
  });

  const followUp = buildLatestExplicitRescheduleDates([{
    clientCode: record.clientCode,
    agreement: record.agreement,
    assignedDate: record.scheduledForDate,
    rescheduleDate: String(record.dynamicValues?.rescheduleDate),
    status: record.status,
    timestamp: record.timestamp,
    countable: true,
  }], '2026-11');
  assert.equal(followUp.get('CL1'), '2026-11-05');
});

test('shows 22 completed records plus 18 pending clients as one 40-client day', () => {
  const allClients = Array.from({ length: 62 }, (_, index) =>
    makeClient(`CL${String(index + 1).padStart(6, '0')}`),
  );
  const completedRecords = allClients.slice(0, 22).map((client, index) =>
    makeRecord(client.code, `2026-11-19T08:${String(index).padStart(2, '0')}:00Z`, {
      scheduledForDate: '2026-11-19',
    }),
  );
  const completedCodes = new Set(completedRecords.map((record) => record.clientCode));
  const scheduledSlots = allClients.slice(22).map((client, index) => makeSlot(client, index + 1));
  const pendingSlots = preserveCompletedDailySlots(scheduledSlots, {
    target: 40,
    dateKey: '2026-11-19',
    completedCodes,
    resolvedCodes: new Set(),
    completedDailySlotKeys: new Set(),
  });

  const displayed = buildDailyAgendaDisplaySlots(
    pendingSlots,
    completedRecords,
    allClients,
    19,
  );

  assert.equal(pendingSlots.length, 18);
  assert.equal(displayed.length, 40);
  assert.equal(displayed.filter((slot) => slot.management).length, 22);
  assert.equal(new Set(displayed.map((slot) => slot.client.code)).size, 40);
});

test('calendar counts managed assignments separately from managed work outside the agenda', () => {
  const allClients = Array.from({ length: 40 }, (_, index) => makeClient(`CL${index + 1}`));
  const completedRecords = allClients.map((client, index) =>
    makeRecord(client.code, `2026-11-06T08:${String(index).padStart(2, '0')}:00Z`, {
      scheduledForDate: '2026-11-06',
    }),
  );
  const partiallyRetainedPlan = allClients.slice(0, 17).map((client, index) => makeSlot(client, index + 1));
  const displayed = buildDailyAgendaDisplaySlots(
    partiallyRetainedPlan,
    completedRecords,
    allClients,
    6,
  );

  assert.equal(displayed.length, 40);
  assert.deepEqual(getDailyAgendaDisplayCounts(displayed), {
    managedCount: 17,
    pendingCount: 0,
  });
  assert.equal(getDailyAgendaManagementBreakdown(displayed).assigned, 17);
});

test('deduplicates completed clients by using their latest record and never duplicates pending rows', () => {
  const client = makeClient('CL1');
  const duplicatePending = makeSlot(client, 1);
  const records = [
    makeRecord('CL1', '2026-11-04T14:00:00.000Z', { observations: 'Registro anterior' }),
    makeRecord('CL1', '2026-11-04T15:00:00.000Z', { observations: 'Registro final' }),
  ];

  const displayed = buildDailyAgendaDisplaySlots([duplicatePending], records, [client], 4);

  assert.equal(displayed.length, 1);
  assert.equal(displayed[0].management?.observations, 'Registro final');
});

test('a persisted but compliance-invalid management is still a completed daily slot', () => {
  const record = makeRecord('CL1', '2026-11-04T14:00:00.000Z', {
    aiVerdict: 'Inválida',
  });

  assert.equal(isPersistedManagement(record), true);
  const displayed = buildDailyAgendaDisplaySlots(
    [makeSlot(makeClient('CL1'), 1)],
    [record],
    [makeClient('CL1')],
    4,
  );
  assert.equal(displayed[0].management?.id, record.id);
  assert.deepEqual(getDailyAgendaManagementBreakdown(displayed), {
    assigned: 1,
    valid: 0,
    notValid: 1,
    notManaged: 0,
  });
});

test('does not move a client to the front after its assigned turn is completed', () => {
  const clients = Array.from({ length: 6 }, (_, index) => makeClient(`CL${index + 1}`));
  const slots = clients.map((client, index) => makeSlot(client, index + 1));
  const completedRecord = makeRecord('CL5', '2026-11-04T15:00:00.000Z');

  const displayed = buildDailyAgendaDisplaySlots(slots, [completedRecord], clients, 4);

  assert.deepEqual(displayed.map((slot) => slot.client.code), [
    'CL1',
    'CL2',
    'CL3',
    'CL4',
    'CL5',
    'CL6',
  ]);
  assert.equal(displayed[4].management?.clientCode, 'CL5');
  assert.equal(displayed[4].turnNumber, 5);
});

test('exports completed details and safely escapes print report content', () => {
  const client = makeClient('CL1');
  const record = makeRecord('CL1', '2026-11-04T14:00:00.000Z', {
    observations: '<script>alert("x")</script>',
    deadlineDate: '2026-11-07',
    committedAmount: 100,
    contactName: 'Ana & Luis',
    contactPhone: '555-0100',
    dynamicValues: {
      paymentDate: '2026-11-04',
      paymentMadeBy: 'Ana',
      paymentEvidenceName: 'recibo.pdf',
      paymentEvidencePath: 'private/path/recibo.pdf',
      scheduledForDate: '2026-11-04',
    },
  });

  const slots = buildDailyAgendaDisplaySlots([], [record], [client], 4);
  const rows = buildDailyAgendaReportRows(slots, 'El Salvador');
  const html = createDailyAgendaPrintHtml(rows, {
    agentName: 'Mirna',
    countryLabel: 'El Salvador',
    dateLabel: '04 de noviembre de 2026',
    dateKey: '2026-11-04',
  });

  assert.equal(rows[0].Estado, 'Gestionado');
  assert.match(String(rows[0].Clasificación), /Válida/);
  assert.equal(rows[0]['Persona de contacto'], 'Ana & Luis');
  assert.equal(rows[0]['Fecha de pago'], '2026-11-04');
  assert.equal(rows[0].Comprobante, 'recibo.pdf');
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /private\/path/);
  assert.match(html, /válidas · promesas \/ pagos/);
  assert.match(html, /no válidas · escalados \/ reprogramaciones \/ no contacto/);
});

test('breaks assigned calls into valid, non-valid, and not managed without overlap', () => {
  const clients = Array.from({ length: 40 }, (_, index) => makeClient(`CL${index + 1}`));
  const validRecords = [
    makeRecord('CL1', '2026-11-04T14:00:00.000Z', {
      agreement: 'Promesa de Pago', deadlineDate: '2026-11-07', committedAmount: 100,
      dynamicValues: { sanTipificationCode: '200', gestionado: 'S' },
    }),
    makeRecord('CL2', '2026-11-04T14:10:00.000Z', {
      agreement: 'Negociación de Cuotas', deadlineDate: '2026-11-07', committedAmount: 100,
      dynamicValues: { sanTipificationCode: '214', gestionado: 'S' },
    }),
    makeRecord('CL3', '2026-11-04T14:20:00.000Z', {
      agreement: 'Pago realizado', status: 'Resuelto',
      dynamicValues: { sanTipificationCode: '209', gestionado: 'S', paymentOutcome: 'payment_received', summaryOnly: true },
    }),
  ];
  const nonValidRecords = ['100', '101', '103', '203', '405', '406', '409', '204', '201'].map((code, index) =>
    makeRecord(`CL${index + 4}`, `2026-11-04T14:${String(30 + index).padStart(2, '0')}:00.000Z`, {
      contactSuccess: 'No', agreement: 'Sin Acuerdo', status: 'Reprogramado',
      dynamicValues: { sanTipificationCode: code, gestionado: 'N', rescheduleDate: '2026-11-06' },
    }),
  );
  const slots = clients.map((client, index) => makeSlot(client, index + 1));
  const displayed = buildDailyAgendaDisplaySlots(slots, [...validRecords, ...nonValidRecords], clients, 4);

  const breakdown = getDailyAgendaManagementBreakdown(displayed);
  assert.deepEqual(breakdown, {
    assigned: 40,
    valid: 3,
    notValid: 9,
    notManaged: 28,
  });
  assert.equal(breakdown.valid + breakdown.notValid + breakdown.notManaged, breakdown.assigned);

  const rows = buildDailyAgendaReportRows(displayed, 'El Salvador');
  const html = createDailyAgendaPrintHtml(rows, {
    agentName: 'Mirna',
    countryLabel: 'El Salvador',
    dateLabel: '01 de diciembre de 2026',
    dateKey: '2026-12-01',
  });
  assert.match(html, /<strong>40<\/strong> asignadas/);
  assert.match(html, /<strong>3<\/strong> válidas/);
  assert.match(html, /<strong>9<\/strong> no válidas/);
  assert.match(html, /<strong>28<\/strong> sin gestión/);
});

test('calculates compliance from valid and non-valid calls, excluding pending calls', () => {
  assert.equal(getManagementCompliancePercent({
    assigned: 40,
    valid: 3,
    notValid: 9,
  }), 30);
  assert.equal(getManagementCompliancePercent({
    assigned: 3,
    valid: 1,
    notValid: 0,
  }), 33.3);
  assert.equal(getManagementCompliancePercent({
    assigned: 0,
    valid: 0,
    notValid: 0,
  }), null);
});

test('matches persisted managements recorded on an assigned day even when scheduledForDate points to another assigned day', () => {
  const dec7Clients = ['CL003304', 'CL003475', 'CL003573', 'CL003580'].map(makeClient);
  const dec7Slots = dec7Clients.map((client, index) => makeSlot(client, index + 1));
  // Even when the same clients also appear on Dec 8 / Dec 17 in the monthly plan,
  // a management actually recorded on Dec 7 for a Dec 7 assigned slot belongs to Dec 7.
  const dec8Slots = dec7Clients.map((client, index) => ({
    ...makeSlot(client, index + 1),
    scheduledDay: 8,
    callRoundLabel: 'Reprogramación programada',
  }));
  const dec17Slots = dec7Clients.map((client, index) => ({
    ...makeSlot(client, index + 1),
    scheduledDay: 17,
  }));
  const lookup = buildAssignedAgendaLookup(
    [
      ['2026-12-07', dec7Slots],
      ['2026-12-08', dec8Slots],
      ['2026-12-17', dec17Slots],
    ],
    ['2026-12-07', '2026-12-08', '2026-12-17'],
  );

  const records = [
    makeRecord('CL003304', '2026-12-07T22:39:33.619Z', { scheduledForDate: '2026-12-08', status: 'Reprogramado' }),
    makeRecord('CL003475', '2026-12-07T22:49:53.810Z', { scheduledForDate: '2026-12-08' }),
    makeRecord('CL003573', '2026-12-07T23:05:21.773Z', { scheduledForDate: '2026-12-17', status: 'Reprogramado' }),
    makeRecord('CL003580', '2026-12-07T23:08:18.787Z', { scheduledForDate: '2026-12-17' }),
  ];

  const dec7Records = getPersistedManagementsForDate(records, '2026-12-07', lookup);
  assert.deepEqual(dec7Records.map((r) => r.clientCode), ['CL003304', 'CL003475', 'CL003573', 'CL003580']);

  const displayed = buildDailyAgendaDisplaySlots(dec7Slots, dec7Records, dec7Clients, 7);
  const counts = getDailyAgendaDisplayCounts(displayed);
  assert.deepEqual(counts, { managedCount: 4, pendingCount: 0 });
  assert.equal(displayed.some((slot) => slot.outsideAgenda), false);
});

test('never leaks a prior day reschedule management onto the next day follow-up slot', () => {
  const client = makeClient('CL003510');
  const dec8Slot = {
    ...makeSlot(client, 9),
    scheduledDay: 8,
    callRoundLabel: 'Reprogramación programada',
  };
  // Simulates viewing Dec 8 when Dec 7's snapshot is not loaded (only Dec 8 is verified).
  const lookup = buildAssignedAgendaLookup(
    [['2026-12-08', [dec8Slot]]],
    ['2026-12-08'],
  );

  const dec7Reschedule = makeRecord('CL003510', '2026-12-07T21:01:14.000Z', {
    scheduledForDate: '2026-12-07',
    status: 'Reprogramado',
    dynamicValues: {
      scheduledForDate: '2026-12-07',
      rescheduleDate: '2026-12-08',
    },
  });

  const dec8Records = getPersistedManagementsForDate([dec7Reschedule], '2026-12-08', lookup);
  assert.equal(dec8Records.length, 0);

  const dec8Displayed = buildDailyAgendaDisplaySlots([dec8Slot], dec8Records, [client], 8);
  assert.deepEqual(getDailyAgendaDisplayCounts(dec8Displayed), { managedCount: 0, pendingCount: 1 });
});

test('routes early managements saved with today date onto their originally assigned agenda day', () => {
  const dec7Client = makeClient('CL003304');
  const dec14Clients = ['CL003259', 'CL000002', 'CL003429'].map(makeClient);
  const dec7Slots = [makeSlot(dec7Client, 1)];
  const dec14Slots = dec14Clients.map((client, index) => makeSlot(client, index + 1));
  const lookup = buildAssignedAgendaLookup([
    ['2026-12-07', dec7Slots],
    ['2026-12-14', dec14Slots],
  ]);

  // Worked ahead on Dec 7 with scheduledForDate mistakenly saved as 2026-12-07
  const records = [
    makeRecord('CL003304', '2026-12-07T15:00:00.000Z', { scheduledForDate: '2026-12-07' }),
    makeRecord('CL003259', '2026-12-07T14:58:49.000Z', { scheduledForDate: '2026-12-07' }),
    makeRecord('CL000002', '2026-12-07T15:00:42.000Z', { scheduledForDate: '2026-12-07' }),
    makeRecord('CL003429', '2026-12-07T15:05:53.000Z', { scheduledForDate: '2026-12-07' }),
  ];

  const dec7Records = getPersistedManagementsForDate(records, '2026-12-07', lookup);
  assert.deepEqual(dec7Records.map((r) => r.clientCode), ['CL003304']);
  const dec7Displayed = buildDailyAgendaDisplaySlots(dec7Slots, dec7Records, [dec7Client, ...dec14Clients], 7);
  assert.equal(dec7Displayed.length, 1);
  assert.equal(dec7Displayed.some((slot) => slot.outsideAgenda), false);

  const dec14Records = getPersistedManagementsForDate(records, '2026-12-14', lookup);
  assert.deepEqual(dec14Records.map((r) => r.clientCode), ['CL003259', 'CL000002', 'CL003429']);
  const dec14Displayed = buildDailyAgendaDisplaySlots(dec14Slots, dec14Records, [dec7Client, ...dec14Clients], 14);
  const dec14Breakdown = getDailyAgendaManagementBreakdown(dec14Displayed);
  assert.equal(dec14Breakdown.assigned, 3);
  assert.equal(dec14Breakdown.notManaged, 0);
  assert.equal(getManagementCompliancePercent(dec14Breakdown), 100);
});
