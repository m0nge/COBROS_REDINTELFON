import assert from 'node:assert/strict';
import test from 'node:test';
import { getGeneralPortfolioManagementBlockReason } from '../src/utils/managementEligibility.ts';

const today = '2026-11-27';

function promise(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: '2026-11-27T10:00:00-06:00',
    agreement: 'Promesa de Pago',
    contactSuccess: 'Sí',
    deadlineDate: '2026-11-28',
    committedAmount: 100,
    status: 'Contactado',
    dynamicValues: {},
    ...overrides,
  };
}

test('blocks a valid promise until the promised day has passed', () => {
  assert.equal(getGeneralPortfolioManagementBlockReason([promise()], today), 'promise_pending');
  assert.equal(
    getGeneralPortfolioManagementBlockReason([promise({ deadlineDate: today })], today),
    'promise_pending',
  );
});

test('allows an expired, invalid, or already paid promise', () => {
  assert.equal(
    getGeneralPortfolioManagementBlockReason([promise({ deadlineDate: '2026-11-26' })], today),
    null,
  );
  assert.equal(
    getGeneralPortfolioManagementBlockReason([promise({ aiVerdict: 'Inválida' })], today),
    null,
  );
  assert.equal(
    getGeneralPortfolioManagementBlockReason([promise({ dynamicValues: { promiseVerificationStatus: 'paid' } })], today),
    null,
  );
  assert.equal(
    getGeneralPortfolioManagementBlockReason([
      promise({ timestamp: '2026-11-26T10:00:00-06:00', deadlineDate: '2026-11-30' }),
      promise({
        timestamp: '2026-11-27T11:00:00-06:00',
        deadlineDate: '2026-11-30',
        dynamicValues: { promiseVerificationStatus: 'paid' },
      }),
    ], today),
    null,
  );
});

test('allows a promise after a verified payment and blocks a newer promise', () => {
  const payment = {
    timestamp: '2026-11-27T11:00:00-06:00',
    agreement: 'Pago realizado',
    status: 'Resuelto',
    dynamicValues: { paymentOutcome: 'payment_received', paymentDate: today, paymentEvidencePath: 'receipt.png' },
  };
  assert.equal(getGeneralPortfolioManagementBlockReason([promise(), payment], today), null);
  assert.equal(
    getGeneralPortfolioManagementBlockReason([promise(), payment, promise({
      timestamp: '2026-11-27T12:00:00-06:00',
    })], today),
    'promise_pending',
  );
});

test('blocks only a reschedule date that has not arrived', () => {
  const reschedule = {
    timestamp: '2026-11-27T10:00:00-06:00',
    status: 'Reprogramado',
    dynamicValues: { rescheduleDate: '2026-11-28' },
  };
  assert.equal(getGeneralPortfolioManagementBlockReason([reschedule], today), 'rescheduled_future');
  assert.equal(
    getGeneralPortfolioManagementBlockReason([{
      ...reschedule,
      dynamicValues: { rescheduleDate: today },
    }], today),
    null,
  );
  assert.equal(
    getGeneralPortfolioManagementBlockReason([reschedule, {
      timestamp: '2026-11-27T11:00:00-06:00',
      status: 'Contactado',
      dynamicValues: {},
    }], today),
    null,
  );
});

test('tipifications that end the agent work remove the client from the lists', async () => {
  const { getTipificationRemovalReason } = await import('../src/utils/managementEligibility.ts');
  const record = (code: string, managed: string, timestamp: string) => ({
    timestamp,
    dynamicValues: { sanTipificationCode: code, gestionado: managed },
  });
  assert.equal(getTipificationRemovalReason([record('406', 'S', '2025-01-10T15:00:00Z')], '2026-12-01'), 'client_closed');
  assert.equal(getTipificationRemovalReason([record('406', 'N', '2026-12-01T15:00:00Z')], '2026-12-01'), null);
  assert.equal(getTipificationRemovalReason([record('103', 'S', '2026-11-20T15:00:00Z')], '2026-12-01'), 'escalated');
  assert.equal(getTipificationRemovalReason([
    record('203', 'S', '2026-11-20T15:00:00Z'),
    record('200', 'S', '2026-11-25T15:00:00Z'),
  ], '2026-12-01'), null);
  assert.equal(getTipificationRemovalReason([record('101', 'S', '2026-12-01T15:00:00Z')], '2026-12-01'), 'client_current');
  assert.equal(getTipificationRemovalReason([record('101', 'S', '2026-11-28T15:00:00Z')], '2026-12-01'), null);
});
