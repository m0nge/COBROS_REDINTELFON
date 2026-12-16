import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildInvoiceHistoryPdf } from '../src/utils/invoiceHistoryPdf.ts';

const logoJpeg = new Uint8Array(await readFile(new URL('../public/red_logo.jpg', import.meta.url)));

const row = (document: string, status = 'PENDIENTE') => ({
  document,
  type: 'CCF',
  issued: '2026-12-01',
  due: '2026-12-31',
  total: '$56.50',
  tax: '$6.50',
  net: '$50.00',
  payment: '$0.00',
  paymentDate: '-',
  status,
  control: 'DTE-03-M001P001-000000000000001',
});

test('builds a downloadable PDF containing all selected invoice rows and page breaks', () => {
  const bytes = buildInvoiceHistoryPdf({
    logoJpeg,
    title: 'Detalle de Facturas Pendientes',
    filterLabel: 'Pendientes',
    searchTerm: '',
    generatedAt: '16 dic 2026, 10:30 a. m.',
    rows: Array.from({ length: 35 }, (_, index) =>
      row(`DOC-${index + 1}`, index === 0 ? 'PAGADO' : 'PENDIENTE'),
    ),
    totalFiltered: '$1,977.50',
    totalPendingGlobal: '$2,345.00',
  });
  const pdf = new TextDecoder().decode(bytes);

  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /\/Type \/Pages \/Kids \[[^\]]+\] \/Count 2/);
  assert.match(pdf, /\/Subtype \/Image \/Width 1024 \/Height 1024/);
  assert.ok(pdf.includes('/Logo Do'));
  assert.ok(pdf.includes('0.08 0.16 0.28 rg 26 516 740 18 re f\n1 g\n0.65 G 0.5 w'));
  assert.ok(pdf.includes('0.86 0.96 0.91 rg'));
  assert.ok(pdf.includes('0.99 0.89 0.89 rg'));
  assert.match(pdf, /DOC-1/);
  assert.match(pdf, /DOC-35/);
  assert.ok(pdf.includes('Filtro: Pendientes \\(35 facturas\\)'));
  assert.match(pdf, /Total en lista: \$1,977\.50/);
  assert.match(pdf, /Saldo pendiente global: \$2,345\.00/);
  assert.match(pdf, /startxref\n\d+\n%%EOF$/);
});

test('keeps an empty filtered result as a valid, informative PDF', () => {
  const pdf = new TextDecoder().decode(buildInvoiceHistoryPdf({
    logoJpeg,
    title: 'Detalle de Facturas Pagadas',
    filterLabel: 'Pagadas',
    searchTerm: 'inexistente',
    generatedAt: '16 dic 2026',
    rows: [],
    totalFiltered: '$0.00',
    totalPendingGlobal: '$0.00',
  }));

  assert.match(pdf, /No hay facturas para los filtros seleccionados/);
  assert.match(pdf, /0\.12 0\.16 0\.22 rg\nBT \/F1 8 Tf/);
  assert.ok(pdf.includes('B\\372squeda: inexistente'));
});
