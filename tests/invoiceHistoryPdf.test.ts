import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInvoiceHistoryPdf } from '../src/utils/invoiceHistoryPdf.ts';

const row = (document: string) => ({
  document,
  type: 'CCF',
  issued: '2026-12-01',
  due: '2026-12-31',
  total: '$56.50',
  tax: '$6.50',
  net: '$50.00',
  payment: '$0.00',
  paymentDate: '-',
  status: 'PENDIENTE',
  control: 'DTE-03-M001P001-000000000000001',
});

test('builds a downloadable PDF containing all selected invoice rows and page breaks', () => {
  const bytes = buildInvoiceHistoryPdf({
    title: 'Detalle de Facturas Pendientes',
    filterLabel: 'Pendientes',
    searchTerm: '',
    generatedAt: '16 dic 2026, 10:30 a. m.',
    rows: Array.from({ length: 35 }, (_, index) => row(`DOC-${index + 1}`)),
    totalFiltered: '$1,977.50',
    totalPendingGlobal: '$2,345.00',
  });
  const pdf = new TextDecoder().decode(bytes);

  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /\/Type \/Pages \/Kids \[[^\]]+\] \/Count 2/);
  assert.ok(pdf.includes('0.94 g 26 519 740 18 re f\n0 g\n0.65 G 0.5 w'));
  assert.match(pdf, /DOC-1/);
  assert.match(pdf, /DOC-35/);
  assert.ok(pdf.includes('Filtro: Pendientes \\(35 facturas\\)'));
  assert.match(pdf, /Total en lista: \$1,977\.50/);
  assert.match(pdf, /Saldo pendiente global: \$2,345\.00/);
  assert.match(pdf, /startxref\n\d+\n%%EOF$/);
});

test('keeps an empty filtered result as a valid, informative PDF', () => {
  const pdf = new TextDecoder().decode(buildInvoiceHistoryPdf({
    title: 'Detalle de Facturas Pagadas',
    filterLabel: 'Pagadas',
    searchTerm: 'inexistente',
    generatedAt: '16 dic 2026',
    rows: [],
    totalFiltered: '$0.00',
    totalPendingGlobal: '$0.00',
  }));

  assert.match(pdf, /No hay facturas para los filtros seleccionados/);
  assert.ok(pdf.includes('B\\372squeda: inexistente'));
});
