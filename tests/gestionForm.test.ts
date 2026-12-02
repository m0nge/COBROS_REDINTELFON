import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PAID_TIPIFICATION_CODES,
  PROMISE_TIPIFICATION_CODES,
  TELEGESTION_TIPIFICATIONS,
  defaultManagedForTipification,
  filterTelegestionTipifications,
  gestionFieldsForTipification,
  telegestionOutcome,
} from '../shared/telegestion.ts';

const fields = (outcome: string) => ({
  promise: outcome === 'promise',
  payment: outcome === 'payment',
  reschedule: outcome === 'reschedule',
  close: outcome === 'close',
  escalate: outcome === 'escalate',
});

test('each tipification asks for the fields of its group when managed', () => {
  const expected: Record<string, string[]> = {
    payment: ['209', '206', '413', '205', '202'],
    promise: ['207', '415', '304', '412', '411', '214', '200', '404'],
  };
  for (const [outcome, codes] of Object.entries(expected)) {
    for (const code of codes) {
      assert.deepEqual(gestionFieldsForTipification(code, 'S'), fields(outcome), code);
    }
  }
  const grouped = new Set(Object.values(expected).flat());
  for (const { code } of TELEGESTION_TIPIFICATIONS) {
    if (!grouped.has(code)) {
      assert.deepEqual(gestionFieldsForTipification(code, 'S'), fields('reschedule'), code);
      assert.equal(telegestionOutcome(code, 'S'), 'reschedule', code);
    }
  }
  assert.equal(gestionFieldsForTipification('999', 'S'), null);
});

test('without contact every tipification is a reschedule', () => {
  for (const { code } of TELEGESTION_TIPIFICATIONS) {
    assert.equal(telegestionOutcome(code, 'N'), 'reschedule', code);
  }
});

test('default managed answer follows the tipification group', () => {
  assert.equal(defaultManagedForTipification('200'), 'S');
  assert.equal(defaultManagedForTipification('413'), 'S');
  assert.equal(defaultManagedForTipification('406'), 'N');
  assert.equal(defaultManagedForTipification('103'), 'N');
  assert.equal(defaultManagedForTipification('100'), 'N');
});

test('the catalog and search match the SAN list', () => {
  assert.deepEqual([...PROMISE_TIPIFICATION_CODES].sort(), ['200', '207', '214', '304', '404', '411', '412', '415']);
  assert.deepEqual([...PAID_TIPIFICATION_CODES].sort(), ['202', '205', '206', '209', '413']);
  assert.equal(TELEGESTION_TIPIFICATIONS.length, 44);
  assert.equal(
    TELEGESTION_TIPIFICATIONS.find((option) => option.code === '410')?.label,
    'PENDIENTE FIRMA CONTRATO    -GOB-',
  );
  assert.deepEqual(
    filterTelegestionTipifications('promesa').map((option) => option.code),
    ['204', '202', '200', '201'],
  );
  assert.deepEqual(filterTelegestionTipifications('209').map((option) => option.code), ['209']);
  assert.deepEqual(filterTelegestionTipifications('teléfonico').map((option) => option.code), ['205']);
  assert.equal(filterTelegestionTipifications('   ').length, TELEGESTION_TIPIFICATIONS.length);
});
