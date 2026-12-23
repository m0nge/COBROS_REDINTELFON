import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveClientIdentity } from '../shared/clientIdentity.ts';

test('corrects the verified El Salvador client name regardless of the SAP display name', () => {
  assert.deepEqual(
    resolveClientIdentity('SV', 'CL003564', 'SUPER FAST, SOCIEDAD ANONIMA DE CAPITAL VARIABLE', 'PERSONA NATURAL'),
    {
      name: 'MOREIRA AREVALO, IVETTE CAROLINA',
      warning: 'Se corrigió el nombre porque SAP devolvió una razón social para una ficha de persona natural.',
    },
  );
});

test('suppresses a legal-entity name that conflicts with a natural-person classification', () => {
  const result = resolveClientIdentity('SV', 'CL999999', 'Empresa Ejemplo, S.A. de C.V.', 'Persona Natural');
  assert.equal(result.name, 'CL999999');
  assert.match(result.warning || '', /contradice la clasificación/);
});

test('keeps consistent names and does not cross country-specific client identities', () => {
  assert.deepEqual(
    resolveClientIdentity('SV', 'CL000001', 'Comercial Ejemplo, S.A. de C.V.', 'Persona Jurídica'),
    { name: 'Comercial Ejemplo, S.A. de C.V.', warning: null },
  );
  assert.deepEqual(
    resolveClientIdentity('GT', 'CL003564', 'SUPER FAST, SOCIEDAD ANONIMA', 'Persona Jurídica'),
    { name: 'SUPER FAST, SOCIEDAD ANONIMA', warning: null },
  );
});
