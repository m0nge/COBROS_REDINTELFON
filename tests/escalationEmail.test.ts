import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEscalationSystemUrl,
  createInactiveEscalationEmailHtml,
  createInactiveEscalationEmailSubject,
  getEscalationAdminEmail,
} from '../shared/escalationEmail.ts';

test('routes inactive escalation emails to the right admin per country', () => {
  assert.equal(getEscalationAdminEmail('GT'), 'emendez@red.com.sv');
  assert.equal(getEscalationAdminEmail('SV'), 'fespinal@red.com.sv');
});

test('builds a deep link to the Escalados module in the system', () => {
  assert.equal(
    buildEscalationSystemUrl('SV', 'CL000005'),
    'https://cobranza.red.com.sv/?tab=escalados&pais=SV&cliente=CL000005',
  );
  assert.equal(
    buildEscalationSystemUrl('GT', 'CL999', 'https://cobranza.red.com.sv/'),
    'https://cobranza.red.com.sv/?tab=escalados&pais=GT&cliente=CL999',
  );
});

test('renders branded HTML with agent, client, escaped justification, and CTA button', () => {
  const html = createInactiveEscalationEmailHtml({
    country: 'GT',
    agentName: 'María Fernanda Sandoval',
    clientCode: 'CL000123',
    clientName: 'Empresa Demo S.A.',
    justification: 'Cliente inactivo <solicita> revisión administrativa & cierre.',
    debtAmount: 1250.5,
    daysArrears: 95,
    escalatedAt: '2026-12-17T16:30:00.000Z',
    hasLogoCid: true,
  });

  assert.match(createInactiveEscalationEmailSubject({ country: 'GT', clientCode: 'CL000123', clientName: 'Empresa Demo S.A.' }), /CL000123/);
  assert.match(html, /María Fernanda Sandoval te ha escalado el cliente Empresa Demo S\.A\./);
  assert.match(html, /Justificación del gestor/);
  assert.match(html, /Cliente inactivo &lt;solicita&gt; revisión administrativa &amp; cierre\./);
  assert.match(html, /Q1,250\.50/);
  assert.match(html, /95 días/);
  assert.match(html, /Ir a ver en el sistema/);
  assert.match(html, /https:\/\/cobranza\.red\.com\.sv\/\?tab=escalados&amp;pais=GT&amp;cliente=CL000123/);
  assert.match(html, /cid:red-cobranza-logo/);
});
