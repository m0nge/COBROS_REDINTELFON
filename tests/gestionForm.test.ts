import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PAID_TIPIFICATION_CODES,
  PROMISE_TIPIFICATION_CODES,
  TELEGESTION_TIPIFICATIONS,
  filterTelegestionTipifications,
  gestionFieldsForTipification,
} from '../shared/telegestion.ts';

test('create and edit use the same tipification fields', () => {
  for (const mode of ['create', 'edit'] as const) {
    assert.equal(mode === 'create' || mode === 'edit', true);
    assert.deepEqual(gestionFieldsForTipification('200'), {
      promise: true,
      payment: false,
      reschedule: false,
    });
    assert.deepEqual(gestionFieldsForTipification('207'), {
      promise: true,
      payment: false,
      reschedule: false,
    });
    assert.deepEqual(gestionFieldsForTipification('214'), {
      promise: true,
      payment: false,
      reschedule: false,
    });
    assert.deepEqual(gestionFieldsForTipification('202'), {
      promise: false,
      payment: true,
      reschedule: false,
    });
    assert.deepEqual(gestionFieldsForTipification('209'), {
      promise: false,
      payment: true,
      reschedule: false,
    });
    assert.deepEqual(gestionFieldsForTipification('100'), {
      promise: false,
      payment: false,
      reschedule: true,
    });
    assert.equal(gestionFieldsForTipification('999'), null);
    assert.equal(gestionFieldsForTipification('413')?.payment, false);
  }

  assert.deepEqual([...PROMISE_TIPIFICATION_CODES].sort(), ['200', '207', '214']);
  assert.deepEqual([...PAID_TIPIFICATION_CODES].sort(), ['202', '209']);
  assert.equal(TELEGESTION_TIPIFICATIONS.some((option) => option.code === '202' && option.label === 'PROMESA CUMPLIDA'), true);
  assert.equal(TELEGESTION_TIPIFICATIONS.some((option) => option.code === '209' && option.label === 'ACUERDO CUMPLIDO'), true);
  assert.equal(
    TELEGESTION_TIPIFICATIONS.find((option) => option.code === '410')?.label,
    'PENDIENTE FIRMA CONTRATO    -GOB-',
  );
  assert.equal(TELEGESTION_TIPIFICATIONS.length, 44);
  assert.deepEqual(
    filterTelegestionTipifications('promesa').map((option) => option.code),
    ['204', '202', '200', '201'],
  );
  assert.deepEqual(filterTelegestionTipifications('209').map((option) => option.code), ['209']);
  assert.equal(filterTelegestionTipifications('   ').length, TELEGESTION_TIPIFICATIONS.length);
});
