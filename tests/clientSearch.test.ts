import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeClientSearchText } from '../src/utils/clientSearch.ts';

test('matches a company name when the search omits spaces and punctuation', () => {
  const name = normalizeClientSearchText('SUPER FAST, SOCIEDAD ANONIMA DE CAPITAL VARIABLE');
  const query = normalizeClientSearchText('superfast');

  assert.equal(name.includes(query), true);
});

test('normalizes accents, phone formatting, and client codes consistently', () => {
  assert.equal(normalizeClientSearchText('Ivette Carolína'), 'ivettecarolina');
  assert.equal(normalizeClientSearchText('CL 003-530'), 'cl003530');
  assert.equal(normalizeClientSearchText('+503 6060-8401'), '50360608401');
});
