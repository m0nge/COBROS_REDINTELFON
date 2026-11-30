import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isNewDateWithinCurrentManagementMonth,
  isValidFutureRescheduleDate,
} from '../server/managementDates.ts';

test('new promise dates stay in the current management month', () => {
  assert.equal(
    isNewDateWithinCurrentManagementMonth('2026-11-18', '2026-11-25', '2026-11-23'),
    true,
  );
  assert.equal(
    isNewDateWithinCurrentManagementMonth('2026-11-18', '2026-12-01', '2026-11-23'),
    false,
  );
  assert.equal(
    isNewDateWithinCurrentManagementMonth('2026-11-18', '2026-11-22', '2026-11-23'),
    false,
  );
  assert.equal(
    isNewDateWithinCurrentManagementMonth('2026-12-01', '2026-12-10', '2026-11-23'),
    false,
  );
});

test('editing can preserve an existing historical promise date', () => {
  assert.equal(
    isNewDateWithinCurrentManagementMonth('2026-11-18', '2026-11-20', '2026-12-01', '2026-11-20'),
    true,
  );
  assert.equal(
    isNewDateWithinCurrentManagementMonth('2026-11-18', '2026-12-10', '2026-12-01', '2026-11-20'),
    false,
  );
});

test('reschedule dates may cross months but cannot be past or impossible', () => {
  assert.equal(isValidFutureRescheduleDate('2026-12-01', '2026-11-30'), true);
  assert.equal(isValidFutureRescheduleDate('2026-12-01', '2026-12-01'), true);
  assert.equal(isValidFutureRescheduleDate('2026-11-29', '2026-11-30'), false);
  assert.equal(isValidFutureRescheduleDate('2026-11-31', '2026-11-30'), false);
});
