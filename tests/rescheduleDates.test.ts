import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampRescheduleDateToNextBusinessDay,
  getNextBusinessDayKey,
} from '../shared/rescheduleDates.ts';
import { getGeneralPortfolioManagementBlockReason } from '../src/utils/managementEligibility.ts';

test('getNextBusinessDayKey advances Monday-Thursday by one day and Friday-Sunday to Monday', () => {
  assert.equal(getNextBusinessDayKey('2026-12-21'), '2026-12-22'); // Mon -> Tue
  assert.equal(getNextBusinessDayKey('2026-12-22'), '2026-12-23'); // Tue -> Wed
  assert.equal(getNextBusinessDayKey('2026-12-23'), '2026-12-24'); // Wed -> Thu
  assert.equal(getNextBusinessDayKey('2026-12-24'), '2026-12-25'); // Thu -> Fri
  assert.equal(getNextBusinessDayKey('2026-12-25'), '2026-12-28'); // Fri -> Mon
  assert.equal(getNextBusinessDayKey('2026-12-26'), '2026-12-28'); // Sat -> Mon
  assert.equal(getNextBusinessDayKey('2026-12-27'), '2026-12-28'); // Sun -> Mon
  assert.equal(getNextBusinessDayKey('2026-12-31'), '2027-01-01'); // Thu -> Fri across year
  assert.equal(getNextBusinessDayKey('2027-01-01'), '2027-01-04'); // Fri -> Mon across year
});

test('clampRescheduleDateToNextBusinessDay neutralizes far-out historical reschedules', () => {
  assert.equal(clampRescheduleDateToNextBusinessDay('2026-12-30', '2026-12-21'), '2026-12-22');
  assert.equal(clampRescheduleDateToNextBusinessDay('2027-01-15', '2026-12-25'), '2026-12-28');
  assert.equal(clampRescheduleDateToNextBusinessDay('2026-12-22', '2026-12-21'), '2026-12-22');
});

test('historical far-out reschedules no longer block a client on following business days', () => {
  const historicalFarReschedule = {
    timestamp: '2026-12-18T16:00:00-06:00', // Friday
    status: 'Reprogramado',
    dynamicValues: { rescheduleDate: '2026-12-30' },
  };
  // Next business day after Friday Dec 18 is Monday Dec 21 -> available on Dec 21 and Dec 22
  assert.equal(getGeneralPortfolioManagementBlockReason([historicalFarReschedule], '2026-12-21'), null);
  assert.equal(getGeneralPortfolioManagementBlockReason([historicalFarReschedule], '2026-12-22'), null);
});
