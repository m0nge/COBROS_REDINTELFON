import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseInactiveSapPayload,
  sortInactiveFillersByLowestMora,
} from '../server/sapInactivePortfolio.ts';
import {
  buildLatestExplicitRescheduleDates,
  buildPromiseUnavailableCodes,
} from '../src/utils/dailyAgenda.ts';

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

test('buildLatestExplicitRescheduleDates honors reprogrammed records even when countable is false', () => {
  const dates = buildLatestExplicitRescheduleDates([
    {
      clientCode: 'CL-ISSS',
      status: 'Reprogramado',
      rescheduleDate: '2026-12-11',
      timestamp: '2026-12-08T16:00:00.000Z',
      countable: false,
    },
  ], '2026-12');

  assert.equal(dates.get('CL-ISSS'), '2026-12-11');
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
