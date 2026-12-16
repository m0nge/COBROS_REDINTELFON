import React, { useState } from 'react';
import { X, Search, FileDown, ExternalLink, Download } from 'lucide-react';
import { SanInvoice } from '../types';
import type { Country } from '../types';
import { buildInvoiceHistoryPdf } from '../utils/invoiceHistoryPdf';

interface FacturasModalProps {
  isOpen: boolean;
  onClose: () => void;
  filter: 'pendientes' | 'mes' | 'pagadas' | 'todas';
  invoices: SanInvoice[];
  country: Country;
}

export const FacturasModal: React.FC<FacturasModalProps> = ({
  isOpen,
  onClose,
  filter: initialFilter,
  invoices,
  country,
}) => {
  const [activeFilter, setActiveFilter] = useState<'pendientes' | 'mes' | 'pagadas' | 'todas'>(initialFilter);
  const [searchTerm, setSearchTerm] = useState('');
  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false);
  const formatSanCurrency = (value: number) => {
    const locale = country === 'GT' ? 'es-GT' : 'en-US';
    const symbol = country === 'GT' ? 'Q' : '$';
    return `${symbol}${value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  if (!isOpen) return null;

  const currentMonthParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/El_Salvador',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const currentYearMonth =
    `${currentMonthParts.find((part) => part.type === 'year')?.value}-` +
    `${currentMonthParts.find((part) => part.type === 'month')?.value}`;
  const parseAmount = (value: unknown): number | null => {
    const normalized = String(value ?? '').trim().replace(/,/g, '');
    if (!normalized) return null;
    const amount = Number(normalized);
    return Number.isFinite(amount) ? amount : null;
  };
  const getOutstanding = (invoice: SanInvoice): number | null => {
    const status = String(invoice.estado || '').trim().toUpperCase();
    if (status === 'PAGADO') return 0;

    const amount = parseAmount(invoice.valordoc);
    if (amount === null) return null;
    if (status === 'PENDIENTE') return Math.max(0, amount);
    if (status === 'PAGO PARCIAL') {
      const paid = parseAmount(invoice.pago);
      return paid === null ? null : Math.max(0, amount - paid);
    }
    return null;
  };

  const sortedInvoices = [...invoices].sort((a, b) => {
    const aOutstanding = getOutstanding(a);
    const bOutstanding = getOutstanding(b);
    const aPend = aOutstanding === null || aOutstanding > 0.01;
    const bPend = bOutstanding === null || bOutstanding > 0.01;
    if (aPend && !bPend) return -1;
    if (!aPend && bPend) return 1;
    return (b.fechaEmision || '').localeCompare(a.fechaEmision || '');
  });

  const filteredInvoices = sortedInvoices.filter((inv) => {
    // Status / date filtering
    const outstanding = getOutstanding(inv);
    const isPagado = outstanding !== null && outstanding <= 0.01;
    const isPendiente = !isPagado;
    const isMes =
      (inv.fechaEmision || '').startsWith(currentYearMonth) ||
      (inv.fechavence || '').startsWith(currentYearMonth);

    if (activeFilter === 'pendientes' && !isPendiente) return false;
    if (activeFilter === 'pagadas' && !isPagado) return false;
    if (activeFilter === 'mes' && !isMes) return false;

    // Search filter
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase();
      const matchDoc = (inv.numdoc || '').toLowerCase().includes(term);
      const matchEntry = (inv.DocEntry || '').toLowerCase().includes(term);
      const matchControl = (inv.num_control || '').toLowerCase().includes(term);
      const matchTipo = (inv.tipodoc || '').toLowerCase().includes(term);
      return matchDoc || matchEntry || matchControl || matchTipo;
    }

    return true;
  });

  const getTitle = () => {
    switch (activeFilter) {
      case 'pendientes':
        return 'Detalle de Facturas Pendientes (Monto Debiendo)';
      case 'mes':
        return 'Detalle de Facturas del Mes Actual';
      case 'pagadas':
        return 'Detalle de Facturas Pagadas';
      case 'todas':
      default:
        return 'Historial Integral de Facturas Emitidas';
    }
  };

  const totalFiltered = filteredInvoices.reduce((acc, invoice) => {
    if (activeFilter === 'pendientes') {
      return acc + (getOutstanding(invoice) ?? 0);
    }
    return acc + (parseFloat(invoice.valordoc) || 0);
  }, 0);

  const totalPendientesGlobal = invoices
    .reduce((total, invoice) => total + (getOutstanding(invoice) ?? 0), 0);

  const downloadPdf = async () => {
    setIsDownloadingPdf(true);
    try {
      const logoResponse = await fetch('/red_logo.jpg');
      const logoJpeg = new Uint8Array(await logoResponse.arrayBuffer());
      const filterLabels = {
        pendientes: 'Pendientes',
        pagadas: 'Pagadas',
        mes: 'Mes actual',
        todas: 'Todas',
      };
      const pdf = buildInvoiceHistoryPdf({
        logoJpeg,
        title: getTitle(),
        filterLabel: filterLabels[activeFilter],
        searchTerm: searchTerm.trim(),
        generatedAt: new Intl.DateTimeFormat('es-SV', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'America/El_Salvador',
        }).format(new Date()),
        rows: filteredInvoices.map((invoice) => ({
          document: invoice.numdoc || invoice.DocEntry || '-',
          type: invoice.tipodoc || 'CCF',
          issued: invoice.fechaEmision || '-',
          due: invoice.fechavence || '-',
          total: formatSanCurrency(parseFloat(invoice.valordoc) || 0),
          tax: formatSanCurrency(parseFloat(invoice.VatSum) || 0),
          net: formatSanCurrency(parseFloat(invoice.valorneto) || 0),
          payment: formatSanCurrency(parseFloat(invoice.pago) || 0),
          paymentDate: invoice.Fecha_aplica_pago ? invoice.Fecha_aplica_pago.split(' ')[0] : '-',
          status: (invoice.estado || '').toUpperCase() === 'PAGADO' ? 'PAGADO' : 'PENDIENTE',
          control: invoice.num_control || invoice.Codgen || '-',
        })),
        totalFiltered: formatSanCurrency(totalFiltered),
        totalPendingGlobal: formatSanCurrency(totalPendientesGlobal),
      });
      const url = URL.createObjectURL(new Blob([pdf], { type: 'application/pdf' }));
      const link = document.createElement('a');
      link.href = url;
      const fileDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/El_Salvador',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      link.download = `facturas-${activeFilter}-${fileDate}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } finally {
      setIsDownloadingPdf(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-sm animate-fade-in">
      <div
        className="w-full max-w-6xl bg-white text-slate-900 rounded-xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white">
          <div className="flex items-center gap-2.5">
            <Search className="w-5 h-5 text-blue-600" />
            <div>
              <h3 className="text-base sm:text-lg font-bold text-slate-900">
                {getTitle()}
              </h3>
              <p className="text-xs text-slate-500">
                Facturas y pagos consultados directamente desde SAN
              </p>
            </div>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 font-bold font-mono">
              {filteredInvoices.length} facturas
            </span>
          </div>

          <div className="flex items-center gap-2">
            {/* Quick Filter Buttons */}
            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs font-medium">
              <button
                type="button"
                onClick={() => setActiveFilter('pendientes')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  activeFilter === 'pendientes'
                    ? 'bg-red-600 text-white font-bold shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pendientes
              </button>
              <button
                type="button"
                onClick={() => setActiveFilter('pagadas')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  activeFilter === 'pagadas'
                    ? 'bg-emerald-600 text-white font-bold shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pagadas
              </button>
              <button
                type="button"
                onClick={() => setActiveFilter('mes')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  activeFilter === 'mes'
                    ? 'bg-blue-600 text-white font-bold shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Mes Actual
              </button>
              <button
                type="button"
                onClick={() => setActiveFilter('todas')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  activeFilter === 'todas'
                    ? 'bg-slate-800 text-white font-bold shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Todas
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Search bar inside modal */}
        <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="relative w-full sm:flex-1 sm:max-w-sm">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              placeholder="Buscar por N° doc, tipo o control..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <div className="flex items-center justify-between gap-3 sm:justify-end">
            <span className="text-[11px] text-slate-500 font-mono whitespace-nowrap">
              {filteredInvoices.length} mostradas de {invoices.length} totales
            </span>
            <button
              type="button"
              onClick={downloadPdf}
              disabled={filteredInvoices.length === 0 || isDownloadingPdf}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
              title="Descargar todas las filas visibles en PDF"
              aria-label="Descargar tabla de facturas en PDF"
            >
              <Download className="h-3.5 w-3.5" />
              {isDownloadingPdf ? 'Preparando PDF…' : 'Descargar PDF'}
            </button>
          </div>
        </div>

        {/* Modal Body: Invoices Table with Horizontal Scroll */}
        <div className="p-4 overflow-x-auto overflow-y-auto flex-1 bg-white">
          {filteredInvoices.length === 0 ? (
            <div className="text-center text-slate-500 py-12 text-sm font-medium">
              No se encontraron facturas para este filtro.
            </div>
          ) : (
            <table className="w-full text-left text-xs border-collapse min-w-[900px]">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider bg-slate-100/70">
                  <th className="py-2.5 px-3">DOCUMENTO</th>
                  <th className="py-2.5 px-2">TIPO</th>
                  <th className="py-2.5 px-2">EMISIÓN</th>
                  <th className="py-2.5 px-2">VENCIMIENTO</th>
                  <th className="py-2.5 px-3">VALOR TOTAL</th>
                  <th className="py-2.5 px-2">IVA</th>
                  <th className="py-2.5 px-2">NETO</th>
                  <th className="py-2.5 px-2">PAGO REGISTRADO</th>
                  <th className="py-2.5 px-2">FECHA PAGO</th>
                  <th className="py-2.5 px-2">ESTADO</th>
                  <th className="py-2.5 px-3">CONTROL DTE</th>
                  <th className="py-2.5 px-3 text-center">ACCIONES</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-800">
                {filteredInvoices.map((inv, idx) => {
                  const isPagado = (inv.estado || '').toUpperCase() === 'PAGADO';
                  const valor = parseFloat(inv.valordoc) || 0;
                  const iva = parseFloat(inv.VatSum) || 0;
                  const neto = parseFloat(inv.valorneto) || 0;
                  const pago = parseFloat(inv.pago) || 0;
                  const pdfUrl = inv.url ? `https://san.red.com.sv/${inv.url}` : null;

                  return (
                    <tr key={inv.DocEntry || inv.DOCENTRY || idx} className="hover:bg-slate-50 transition-colors">
                      <td className="py-2.5 px-3 font-bold text-slate-900 font-mono">
                        {inv.numdoc || inv.DocEntry}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 font-mono text-xs">
                        {inv.tipodoc || 'CCF'}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 text-xs whitespace-nowrap">
                        {inv.fechaEmision}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 text-xs whitespace-nowrap">
                        {inv.fechavence}
                      </td>
                      <td className="py-2.5 px-3 font-extrabold text-slate-900 font-mono whitespace-nowrap">
                        {formatSanCurrency(valor)}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 font-mono text-xs whitespace-nowrap">
                        {formatSanCurrency(iva)}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 font-mono text-xs whitespace-nowrap">
                        {formatSanCurrency(neto)}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 font-mono text-xs whitespace-nowrap">
                        {formatSanCurrency(pago)}
                      </td>
                      <td className="py-2.5 px-2 text-slate-600 text-xs whitespace-nowrap">
                        {inv.Fecha_aplica_pago ? inv.Fecha_aplica_pago.split(' ')[0] : '-'}
                      </td>
                      <td className="py-2.5 px-2">
                        <span
                          className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold ${
                            isPagado
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-red-100 text-red-700'
                          }`}
                        >
                          {isPagado ? 'PAGADO' : 'PENDIENTE'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-500 font-mono text-[10px] max-w-[150px] truncate" title={inv.num_control || inv.Codgen || ''}>
                        {inv.num_control || inv.Codgen || '-'}
                      </td>
                      <td className="py-2.5 px-3 text-center whitespace-nowrap">
                        <div className="flex items-center justify-center gap-1.5">
                          {pdfUrl && (
                            <a
                              href={pdfUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="p-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors"
                              title="Descargar PDF Oficial"
                            >
                              <FileDown className="w-3.5 h-3.5" />
                            </a>
                          )}
                          {inv.link_pago && (
                            <a
                              href={inv.link_pago}
                              target="_blank"
                              rel="noreferrer"
                              className="p-1 rounded bg-blue-50 hover:bg-blue-100 text-blue-600 transition-colors"
                              title="Abrir Pasarela de Pago"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm">
          <div className="flex flex-wrap items-center gap-5 text-slate-700">
            <div>
              <span className="text-slate-500">Total en lista: </span>
              <span className="font-bold text-slate-900 font-mono">
                {formatSanCurrency(totalFiltered)}
              </span>
            </div>

            <div>
              <span className="text-slate-500">Saldo Pendiente Global: </span>
              <span className="font-bold text-red-600 font-mono">
                {formatSanCurrency(totalPendientesGlobal)}
              </span>
            </div>
          </div>

          <button
            onClick={onClose}
            className="px-5 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-medium text-xs transition-colors self-end sm:self-auto"
          >
            Cerrar Detalle
          </button>
        </div>
      </div>
    </div>
  );
};
