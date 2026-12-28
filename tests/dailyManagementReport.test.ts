import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDailyReportEmailHtml,
  getDailyReportMetrics,
  mergeDailyReportRows,
  type DailyReportRow,
} from '../shared/dailyManagementReport.ts';
import {
  getPendingDailyManagementReportDates,
  mergeLedgerRows,
  nextDailyManagementReportDelayMs,
} from '../server/dailyManagementReports.ts';

const rows: DailyReportRow[] = [
  {
    turnNumber: 1,
    clientCode: 'CL000001',
    clientName: 'Cliente Uno',
    classification: 'valid',
    managementType: 'Promesa de Pago',
    channel: 'WhatsApp',
    promiseDate: '2026-12-04',
    amount: 125.5,
    daysArrears: 18,
    comment: 'Confirmó el pago.',
  },
  {
    turnNumber: 2,
    clientCode: 'CL000002',
    clientName: 'Cliente Dos',
    classification: 'invalid',
    managementType: 'Sin Acuerdo',
    channel: 'Llamada',
    promiseDate: '',
    amount: null,
    daysArrears: 34,
    comment: 'Pidió nueva fecha.',
  },
  {
    turnNumber: 3,
    clientCode: 'CL000003',
    clientName: 'Cliente Tres',
    classification: 'valid',
    managementType: 'Pago realizado',
    channel: 'WhatsApp',
    promiseDate: '',
    amount: 82,
    daysArrears: 0,
    comment: '',
  },
  {
    turnNumber: 4,
    clientCode: 'CL000004',
    clientName: '<script>alert(1)</script>',
    classification: 'unmanaged',
    managementType: '',
    channel: '',
    promiseDate: '',
    amount: null,
    daysArrears: null,
    comment: '',
  },
];

test('daily report metrics count valid and invalid actions as compliance', () => {
  assert.deepEqual(getDailyReportMetrics(rows), {
    assigned: 4,
    managed: 3,
    valid: 2,
    invalid: 1,
    unmanaged: 1,
    outsideAgenda: 0,
    compliance: 75,
  });
});

test('ledger managements replace assigned snapshots and preserve out-of-agenda details', () => {
  const merged = mergeLedgerRows(
    [snapshotRow('CL001', 1, 12), snapshotRow('CL002', 2, 20)],
    [
      {
        ...rows[0],
        clientCode: 'CL001',
        managementType: 'Promesa anterior',
      },
      {
        ...rows[0],
        clientCode: 'CL001',
        managementType: 'Promesa más reciente',
        promiseDate: '2026-12-08',
      },
      {
        ...rows[1],
        clientCode: 'CL002',
        managementType: 'Reprogramación anterior',
        promiseDate: '2026-12-05',
      },
      {
        ...rows[1],
        clientCode: 'CL002',
        managementType: 'Reprogramación más reciente',
        promiseDate: '2026-12-10',
      },
      {
        ...rows[1],
        clientCode: 'CL003',
        turnNumber: 0,
      },
    ],
  );

  assert.equal(merged.length, 3);
  assert.equal(merged[0].managementType, 'Promesa más reciente');
  assert.equal(merged[0].promiseDate, '2026-12-08');
  assert.equal(merged[1].managementType, 'Reprogramación más reciente');
  assert.equal(merged[1].promiseDate, '2026-12-10');
  assert.equal(merged[2].outsideAgenda, true);
  assert.equal(merged[2].turnNumber, 3);
  assert.deepEqual(getDailyReportMetrics(merged), {
    assigned: 2,
    managed: 2,
    valid: 1,
    invalid: 1,
    unmanaged: 0,
    outsideAgenda: 1,
    compliance: 100,
  });
});

test('the escalation stored in today’s assignment remains the final non-valid result', () => {
  const assignedEscalation = {
    ...snapshotRow('ESCALATED', 1, 25),
    classification: 'invalid' as const,
    managementType: 'Escalado',
    comment: 'No fue posible localizar al cliente.',
  };
  const merged = mergeLedgerRows(
    [assignedEscalation],
    [{ ...rows[0], clientCode: 'ESCALATED', managementType: 'Promesa de Pago' }],
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].managementType, 'Escalado');
  assert.equal(merged[0].classification, 'invalid');
  assert.equal(merged[0].comment, 'No fue posible localizar al cliente.');
  assert.equal(merged[0].outsideAgenda, false);
});

function snapshotRow(
  clientCode: string,
  turnNumber: number,
  daysArrears: number | null,
  callRoundLabel = '1ª Llamada',
): DailyReportRow {
  return {
    turnNumber,
    clientCode,
    clientName: `Cliente ${clientCode}`,
    classification: 'unmanaged',
    managementType: '',
    channel: '',
    promiseDate: '',
    amount: null,
    daysArrears,
    comment: '',
    callRoundLabel,
    balance: 100,
  };
}

test('daily snapshot keeps its order, excludes current clients, and fills a missing mora slot', () => {
  const existing = [
    snapshotRow('AL-DIA', 1, 0),
    ...Array.from({ length: 38 }, (_, index) =>
      snapshotRow(`MORA${String(index + 1).padStart(2, '0')}`, index + 2, index + 1),
    ),
  ];
  const incoming = Array.from({ length: 40 }, (_, index) =>
    snapshotRow(`MORA${String(index + 1).padStart(2, '0')}`, index + 1, index + 1),
  );

  const merged = mergeDailyReportRows(existing, incoming);

  assert.equal(merged.length, 40);
  assert.equal(merged.some((row) => row.clientCode === 'AL-DIA'), false);
  assert.equal(merged[0].clientCode, 'MORA01');
  assert.equal(merged[37].clientCode, 'MORA38');
  assert.equal(merged[38].clientCode, 'MORA39');
  assert.equal(merged[39].clientCode, 'MORA40');
  assert.deepEqual(merged.map((row) => row.turnNumber), Array.from({ length: 40 }, (_, index) => index + 1));
});

test('daily snapshot drops a reprogrammed client who is now current (0 days mora)', () => {
  const merged = mergeDailyReportRows(
    [snapshotRow('REPROGRAMMED-ALDIA', 1, 0, 'Reprogramación programada')],
    [snapshotRow('MORA', 1, 12)],
  );

  assert.deepEqual(merged.map((row) => row.clientCode), ['MORA']);
});

test('daily snapshot keeps an escalated inactive client instead of filling its slot', () => {
  const escalated = {
    ...snapshotRow('ESCALATED', 1, 24, 'Cartera inactiva (menor mora)'),
    classification: 'invalid' as const,
    managementType: 'Escalado',
    comment: 'No fue posible localizar al cliente.',
  };
  const merged = mergeDailyReportRows(
    [snapshotRow('ESCALATED', 1, 24, 'Cartera inactiva (menor mora)')],
    [
      escalated,
      snapshotRow('REPLACEMENT', 2, 18, 'Cartera inactiva (menor mora)'),
    ],
    1,
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].clientCode, 'ESCALATED');
  assert.equal(merged[0].classification, 'invalid');
  assert.equal(merged[0].managementType, 'Escalado');
  assert.equal(merged[0].comment, 'No fue posible localizar al cliente.');
  assert.deepEqual(getDailyReportMetrics(merged), {
    assigned: 1,
    managed: 1,
    valid: 0,
    invalid: 1,
    unmanaged: 0,
    outsideAgenda: 0,
    compliance: 100,
  });
});

test('daily snapshots keep the 40-client assignment separate from managed current clients', () => {
  const existing = [
    ...Array.from({ length: 40 }, (_, index) =>
      snapshotRow(`MORA${String(index + 1).padStart(2, '0')}`, index + 1, index + 1),
    ),
    ...Array.from({ length: 5 }, (_, index) => ({
      ...snapshotRow(`CURRENT${index + 1}`, index + 41, 0),
      classification: 'valid' as const,
      managementType: 'Promesa de Pago',
    })),
  ];
  const incoming = Array.from({ length: 40 }, (_, index) =>
    snapshotRow(`MORA${String(index + 1).padStart(2, '0')}`, index + 1, index + 1),
  );

  const merged = mergeDailyReportRows(existing, incoming);
  const metrics = getDailyReportMetrics(merged);

  assert.equal(metrics.assigned, 40);
  assert.equal(metrics.outsideAgenda, 5);
  assert.equal(merged.filter((row) => row.outsideAgenda).length, 5);
  assert.ok(merged.slice(40).every((row) => row.clientCode.startsWith('CURRENT')));
});

test('daily snapshots cap assignment at 40 and mark completed overflow as outside agenda', () => {
  const incoming = Array.from({ length: 45 }, (_, index) => ({
    ...snapshotRow(`MORA${String(index + 1).padStart(2, '0')}`, index + 1, index + 1),
    classification: index < 40 ? 'unmanaged' as const : 'invalid' as const,
    managementType: index < 40 ? '' : 'Sin Acuerdo',
  }));

  const merged = mergeDailyReportRows([], incoming);
  const metrics = getDailyReportMetrics(merged);

  assert.equal(metrics.assigned, 40);
  assert.equal(metrics.outsideAgenda, 5);
  assert.ok(merged.slice(40).every((row) => row.outsideAgenda === true));
});

test('daily snapshot does not move a client after mora changes during the assigned day', () => {
  const original = snapshotRow('FIXED-CLIENT', 1, 12);
  const updated = {
    ...snapshotRow('FIXED-CLIENT', 1, 0),
    balance: 0,
  };

  const merged = mergeDailyReportRows([original], [updated]);

  assert.equal(merged.length, 1);
  assert.equal(merged[0].clientCode, 'FIXED-CLIENT');
  assert.equal(merged[0].daysArrears, 12);
  assert.equal(merged[0].balance, 100);
});

test('email HTML includes the branded summary and requested detail columns safely', () => {
  const html = createDailyReportEmailHtml(
    { dateKey: '2026-12-02', rows },
    { agentName: 'Gestora de prueba', country: 'SV' },
  );

  assert.match(html, /cid:red-logo/);
  assert.match(html, /Cumplimiento Diario · Cobranza Inteligente/);
  assert.match(html, /Cumplimiento = \(válidas \+ no válidas\) ÷ asignadas/);
  assert.match(html, /75%/);
  assert.match(html, /Fecha de gestión/);
  assert.match(html, /Fecha de promesa/);
  assert.match(html, /Comentario/);
  assert.ok(html.indexOf('Asignadas') < html.indexOf('No gestionadas'));
  assert.ok(html.indexOf('No gestionadas') < html.indexOf('Gestionadas'));
  assert.ok(html.indexOf('Gestionadas') < html.indexOf('Válidas'));
  assert.ok(html.indexOf('Válidas') < html.indexOf('No válidas'));
  assert.ok(html.indexOf('No válidas') < html.indexOf('Cumplimiento</td>'));
  assert.equal((html.match(/height="142"/g) || []).length, 2);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
});

test('scheduler targets 7am in El Salvador local time', () => {
  const beforeSeven = new Date('2026-12-03T12:00:00.000Z');
  const afterSeven = new Date('2026-12-03T13:30:00.000Z');

  assert.equal(nextDailyManagementReportDelayMs(beforeSeven), 60 * 60 * 1000);
  assert.equal(nextDailyManagementReportDelayMs(afterSeven), 23.5 * 60 * 60 * 1000);
});

test('daily report retries unsent snapshots from the previous seven days', () => {
  const dates = getPendingDailyManagementReportDates('2026-12-07', [
    { fecha: '2026-12-04' },
    { fecha: '2026-12-05', enviado_en: '2026-12-06T13:00:00.000Z' },
    { fecha: '2026-12-06' },
    { fecha: '2026-12-07', enviado_en: '2026-12-08T13:00:00.000Z' },
  ], ['2026-12-04', '2026-12-08']);

  assert.deepEqual(dates, ['2026-12-04', '2026-12-06']);
});

test('daily report retries the previous date when no snapshot exists', () => {
  assert.deepEqual(
    getPendingDailyManagementReportDates('2026-12-07', [], ['2026-12-05', '2026-12-07']),
    ['2026-12-05', '2026-12-07'],
  );
});
