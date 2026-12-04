import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDailyReportEmailHtml,
  getDailyReportMetrics,
  type DailyReportRow,
} from '../shared/dailyManagementReport.ts';
import { nextDailyManagementReportDelayMs } from '../server/dailyManagementReports.ts';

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
    compliance: 75,
  });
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
