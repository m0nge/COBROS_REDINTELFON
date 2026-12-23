import assert from 'node:assert/strict';
import test from 'node:test';
import type { RealClient360Data } from '../src/types.ts';
import { getCurrentClient360 } from '../src/utils/client360.ts';

const data: RealClient360Data = {
  clientCode: 'CL003530',
  clientName: 'SUPER FAST, SOCIEDAD ANONIMA DE CAPITAL VARIABLE',
  country: 'SV',
  clientInfo: null,
  anexosData: null,
  invoices: [],
  claims: [],
  payments: [],
  equipment: [],
  summary: {
    totalEmitidasCount: 0,
    totalEmitidasMonto: 0,
    pagadasCount: 0,
    pagadasMonto: 0,
    pendientesCount: 0,
    pendientesMonto: 0,
    mesEmitidasCount: 0,
    mesEmitidasMonto: 0,
    mesPagadasCount: 0,
    mesPagadasMonto: 0,
    mesPendientesCount: 0,
    mesPendientesMonto: 0,
    claimsCount: 0,
  },
};

test('does not expose a previous client SAN response while switching to another code', () => {
  assert.equal(getCurrentClient360(data, 'CL003564', 'SV'), null);
  assert.equal(getCurrentClient360(data, 'CL003530', 'GT'), null);
});

test('exposes SAN response only for the matching client and country', () => {
  assert.equal(getCurrentClient360(data, 'cl003530', 'SV'), data);
});
