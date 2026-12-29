import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isValidNewPromiseDate,
  isValidFutureRescheduleDate,
} from '../server/managementDates.ts';

test('new promise dates can be scheduled in any future month', () => {
  assert.equal(
    isValidNewPromiseDate('2026-11-25', '2026-11-23'),
    true,
  );
  assert.equal(
    isValidNewPromiseDate('2026-12-01', '2026-11-23'),
    true,
  );
  assert.equal(
    isValidNewPromiseDate('2027-01-01', '2026-12-31'),
    true,
  );
  assert.equal(
    isValidNewPromiseDate('2026-11-22', '2026-11-23'),
    false,
  );
  assert.equal(
    isValidNewPromiseDate('2026-11-31', '2026-11-23'),
    false,
  );
});

test('editing can preserve an existing historical promise date', () => {
  assert.equal(
    isValidNewPromiseDate('2026-11-20', '2026-12-01', '2026-11-20'),
    true,
  );
  assert.equal(
    isValidNewPromiseDate('2026-11-30', '2026-12-01', '2026-11-20'),
    false,
  );
  assert.equal(
    isValidNewPromiseDate('2026-12-10', '2026-12-01', '2026-11-20'),
    true,
  );
});

test('new promise dates reject malformed today keys', () => {
  assert.equal(
    isValidNewPromiseDate('2026-12-10', 'not-a-date'),
    false,
  );
});

test('reschedule dates may cross months but cannot be past or impossible', () => {
  assert.equal(isValidFutureRescheduleDate('2026-12-01', '2026-11-30'), true);
  assert.equal(isValidFutureRescheduleDate('2026-12-01', '2026-12-01'), true);
  assert.equal(isValidFutureRescheduleDate('2026-11-29', '2026-11-30'), false);
  assert.equal(isValidFutureRescheduleDate('2026-11-31', '2026-11-30'), false);
});
