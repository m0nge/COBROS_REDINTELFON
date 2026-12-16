import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mapExactSapPortfolioOwnerAssignments,
  mapSapPortfolioAssignments,
  type SapCobrosClient,
  type SapPortfolioAgent,
} from '../server/sapCobrosPortfolio.ts';

const agents: SapPortfolioAgent[] = [
  { id: 'sv-1', name: 'Mirna Dalila Castillo', email: 'mdcastillo@red.com.sv', country: 'SV', role: 'agente', status: 'activo' },
  { id: 'sv-2', name: 'Nelson Barahona', email: 'nbarahona@red.com.sv', country: 'SV', role: 'agente', status: 'activo' },
  { id: 'gt-1', name: 'Karla Reyna de Leon', email: 'kreyna@red.com.gt', country: 'GT', role: 'agente', status: 'activo' },
  { id: 'gt-2', name: 'Miriam Sandoval Wong', email: 'mfsandoval@red.com.gt', country: 'GT', role: 'agente', status: 'activo' },
];

test('maps SV cobros codes to the matching active agents', () => {
  const clients: SapCobrosClient[] = [
    { Codigo: 'CL000001', codigocobros: 'MDCASTILLO' },
    { Codigo: 'CL000002', codigocobros: 'NBARAHONA' },
    { Codigo: 'CL003073', gestor: 'MIRNA DALILA CASTILLO', dias_mora: 0, totalDebt: 0 },
  ];

  assert.deepEqual(mapSapPortfolioAssignments(clients, agents, 'SV'), [
    { pais: 'SV', codigo_cliente: 'CL000001', agente_id: 'sv-1' },
    { pais: 'SV', codigo_cliente: 'CL000002', agente_id: 'sv-2' },
    { pais: 'SV', codigo_cliente: 'CL003073', agente_id: 'sv-1' },
  ]);
});

test('exact SAP owner mapping does not use a prefix to assign a client to the wrong agent', () => {
  const shortNameAgents: SapPortfolioAgent[] = [
    { id: 'sv-mirna', name: 'MIRNA DALILA CASTILLO', email: 'mdcastillo@red.com.sv', country: 'SV', role: 'agente', status: 'activo' },
    { id: 'sv-maria', name: 'MARIA CASTILLO', email: 'mcastillo@red.com.sv', country: 'SV', role: 'agente', status: 'activo' },
  ];

  assert.deepEqual(
    mapExactSapPortfolioOwnerAssignments(
      [{ Codigo: 'CL000001', cobro: 'MIRNA DALILA CASTILLO' }],
      shortNameAgents,
      'SV',
    ),
    [{ pais: 'SV', codigo_cliente: 'CL000001', agente_id: 'sv-mirna' }],
  );
});

test('maps GT names and a shared owner while leaving blank owners unassigned', () => {
  const clients: SapCobrosClient[] = [
    { Codigo: 'CL000101', gestor: 'KARLA REYNA DE LEON' },
    { Codigo: 'CL000102', gestor: 'MIRIAM SANDOVAL WONG' },
    { Codigo: 'CL000103', gestor: 'KREYNA/MSANDOVAL' },
    { Codigo: 'CL000104', gestor: '' },
  ];

  assert.deepEqual(mapSapPortfolioAssignments(clients, agents, 'GT'), [
    { pais: 'GT', codigo_cliente: 'CL000101', agente_id: 'gt-1' },
    { pais: 'GT', codigo_cliente: 'CL000102', agente_id: 'gt-2' },
    { pais: 'GT', codigo_cliente: 'CL000103', agente_id: 'gt-1' },
    { pais: 'GT', codigo_cliente: 'CL000103', agente_id: 'gt-2' },
  ]);
});

test('maps full SAP owner names to short GT agent aliases across 131 and 133 clients', () => {
  const shortNameAgents: SapPortfolioAgent[] = [
    { id: 'gt-karla', name: 'KREYNA', email: 'kreyna@red.com.gt', country: 'GT', role: 'agente', status: 'activo' },
    { id: 'gt-miriam', name: 'MSANDOVAL', email: 'mfsandoval@red.com.gt', country: 'GT', role: 'agente', status: 'activo' },
  ];
  const clients: SapCobrosClient[] = [
    ...Array.from({ length: 131 }, (_, index) => ({
      Codigo: `GT-KARLA-${index + 1}`,
      gestor: 'KARLA REYNA DE LEON',
    })),
    ...Array.from({ length: 133 }, (_, index) => ({
      Codigo: `GT-MIRIAM-${index + 1}`,
      gestor: 'MIRIAM SANDOVAL WONG',
    })),
    ...Array.from({ length: 37 }, (_, index) => ({
      Codigo: `GT-UNASSIGNED-${index + 1}`,
      gestor: '',
      codigocobros: '',
    })),
  ];

  const assignments = mapSapPortfolioAssignments(clients, shortNameAgents, 'GT');
  assert.equal(assignments.filter((assignment) => assignment.agente_id === 'gt-karla').length, 131);
  assert.equal(assignments.filter((assignment) => assignment.agente_id === 'gt-miriam').length, 133);
  assert.equal(assignments.length, 264);
});

test('keeps all 37 clients without a SAP owner unassigned', () => {
  const clients: SapCobrosClient[] = Array.from({ length: 37 }, (_, index) => ({
    Codigo: `UNASSIGNED-${index + 1}`,
    gestor: '',
    codigocobros: '',
  }));
  assert.deepEqual(mapSapPortfolioAssignments(clients, agents, 'GT'), []);
});

test('does not assign clients to inactive agent profiles', () => {
  const inactiveAgent = { ...agents[0], status: 'inactivo' };
  assert.deepEqual(
    mapSapPortfolioAssignments([{ Codigo: 'CL000001', codigocobros: 'MDCASTILLO' }], [inactiveAgent], 'SV'),
    [],
  );
});
