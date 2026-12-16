export interface InvoiceHistoryPdfRow {
  document: string;
  type: string;
  issued: string;
  due: string;
  total: string;
  tax: string;
  net: string;
  payment: string;
  paymentDate: string;
  status: string;
  control: string;
}

interface InvoiceHistoryPdfOptions {
  logoJpeg: Uint8Array;
  title: string;
  filterLabel: string;
  searchTerm: string;
  generatedAt: string;
  rows: InvoiceHistoryPdfRow[];
  totalFiltered: string;
  totalPendingGlobal: string;
}

const pageWidth = 792;
const pageHeight = 612;
const margin = 26;
const tableWidths = [55, 39, 50, 50, 53, 44, 53, 54, 48, 54, 240];
const tableHeaders = ['DOC.', 'TIPO', 'EMISIÓN', 'VENCE', 'TOTAL', 'IVA', 'NETO', 'PAGO', 'F. PAGO', 'ESTADO', 'CONTROL DTE'];
const fontSize = 5.8;
const rowFontSize = 6.2;

const winAnsiSpecialCharacters: Record<number, number> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};

const encodePdfText = (text: string): string =>
  Array.from(text.normalize('NFC'), (character) => {
    const codePoint = character.codePointAt(0) ?? 0x3f;
    const byte = codePoint <= 0xff
      ? codePoint
      : (winAnsiSpecialCharacters[codePoint] ?? 0x3f);
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) {
      return `\\${String.fromCharCode(byte)}`;
    }
    if (byte < 0x20 || byte > 0x7e) {
      return `\\${byte.toString(8).padStart(3, '0')}`;
    }
    return String.fromCharCode(byte);
  }).join('');

const wrapText = (value: string, width: number): string[] => {
  const maxCharacters = Math.max(6, Math.floor((width - 6) / (rowFontSize * 0.52)));
  const text = value || '-';
  const lines: string[] = [];
  for (let start = 0; start < text.length; start += maxCharacters) {
    lines.push(text.slice(start, start + maxCharacters));
  }
  return lines.length ? lines : ['-'];
};

const drawText = (x: number, y: number, text: string, size = fontSize): string =>
  `BT /F1 ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${encodePdfText(text)}) Tj ET\n`;

const drawLogo = (): string => {
  const size = 38;
  const x = pageWidth - margin - size;
  const y = 554;
  const radius = size / 2;
  const handle = radius * 0.55228475;
  const centerX = x + radius;
  const centerY = y + radius;
  return [
    'q ',
    `${centerX + radius} ${centerY} m `,
    `${centerX + radius} ${centerY + handle} ${centerX + handle} ${centerY + radius} ${centerX} ${centerY + radius} c `,
    `${centerX - handle} ${centerY + radius} ${centerX - radius} ${centerY + handle} ${centerX - radius} ${centerY} c `,
    `${centerX - radius} ${centerY - handle} ${centerX - handle} ${centerY - radius} ${centerX} ${centerY - radius} c `,
    `${centerX + handle} ${centerY - radius} ${centerX + radius} ${centerY - handle} ${centerX + radius} ${centerY} c h W n `,
    `${size} 0 0 ${size} ${x} ${y} cm /Logo Do Q\n`,
  ].join('');
};

const makePageHeader = (
  title: string,
  filterLabel: string,
  searchTerm: string,
  generatedAt: string,
): string => {
  let content = '';
  content += '0.08 0.16 0.28 rg\n';
  content += drawText(margin, 581, title, 14);
  content += '0.28 0.32 0.39 rg\n';
  content += drawText(margin, 564, `Filtro: ${filterLabel}`, 7);
  content += drawText(margin, 552, `Generado: ${generatedAt}`, 7);
  if (searchTerm) content += drawText(margin, 540, `Búsqueda: ${searchTerm}`, 7);
  content += drawLogo();

  const tableTop = searchTerm ? 526 : 534;
  content += `0.08 0.16 0.28 rg ${margin} ${tableTop - 18} ${pageWidth - margin * 2} 18 re f\n`;
  content += '1 g\n0.65 G 0.5 w\n';
  content += `${margin} ${tableTop - 18} m ${pageWidth - margin} ${tableTop - 18} l S\n`;
  let x = margin;
  tableHeaders.forEach((header, index) => {
    content += drawText(x + 3, tableTop - 12, header, 6);
    x += tableWidths[index];
    content += `${x} ${tableTop} m ${x} ${tableTop - 18} l S\n`;
  });
  return content;
};

const makePdf = (pages: string[][], logoJpeg: Uint8Array): ArrayBuffer => {
  const objects: string[] = [];
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  const firstPageObject = 5;
  const pageReferences = pages.map((_, index) => `${firstPageObject + index * 2} 0 R`).join(' ');
  objects.push(`<< /Type /Pages /Kids [${pageReferences}] /Count ${pages.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const logoHex = Array.from(logoJpeg, (byte) => byte.toString(16).padStart(2, '0')).join('');
  objects.push(
    `<< /Type /XObject /Subtype /Image /Width 1024 /Height 1024 /ColorSpace /DeviceRGB ` +
    `/BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length ${logoHex.length + 1} >>\n` +
    `stream\n${logoHex}>\nendstream`,
  );

  pages.forEach((commands, index) => {
    const pageObject = firstPageObject + index * 2;
    const streamObject = pageObject + 1;
    const stream = commands.join('');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
      `/Resources << /Font << /F1 3 0 R >> /XObject << /Logo 4 0 R >> >> ` +
      `/Contents ${streamObject} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  });

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  const bytes = new TextEncoder().encode(pdf);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

export const buildInvoiceHistoryPdf = (options: InvoiceHistoryPdfOptions): ArrayBuffer => {
  const pages: string[][] = [[]];
  const getTableTop = () => options.searchTerm ? 526 : 534;
  let pageIndex = 0;
  let rowTop = getTableTop() - 18;
  let rowIndex = 0;

  options.rows.forEach((row) => {
    const values = [
      row.document,
      row.type,
      row.issued,
      row.due,
      row.total,
      row.tax,
      row.net,
      row.payment,
      row.paymentDate,
      row.status,
      row.control,
    ];
    const linesByCell = values.map((value, index) => wrapText(value, tableWidths[index]));
    const rowHeight = Math.max(18, ...linesByCell.map((lines) => lines.length * 7 + 5));
    if (rowTop - rowHeight < 45 && pages[pageIndex].length > 0) {
      pageIndex += 1;
      pages.push([]);
      rowTop = getTableTop() - 18;
    }

    const rowBottom = rowTop - rowHeight;
    pages[pageIndex].push(
      `${rowIndex % 2 === 0 ? '1 g' : '0.97 g'} ${margin} ${rowBottom} ${pageWidth - margin * 2} ${rowHeight} re f\n`,
      '0.12 0.16 0.22 rg\n',
    );
    let x = margin;
    linesByCell.forEach((lines, columnIndex) => {
      if (columnIndex === 9) {
        const isPaid = row.status.toUpperCase() === 'PAGADO';
        const badgeFill = isPaid ? '0.86 0.96 0.91' : '0.99 0.89 0.89';
        const badgeText = isPaid ? '0.05 0.43 0.27' : '0.66 0.12 0.16';
        const badgeWidth = Math.min(tableWidths[columnIndex] - 6, lines[0].length * 3.6 + 8);
        const badgeY = rowBottom + (rowHeight - 11) / 2;
        pages[pageIndex].push(
          `${badgeFill} rg ${x + 3} ${badgeY} ${badgeWidth} 11 re f\n`,
          `${badgeText} rg\n`,
          drawText(x + 7, badgeY + 3, lines[0], 5.6),
          '0.12 0.16 0.22 rg\n',
        );
      } else {
        lines.forEach((line, lineIndex) => {
          pages[pageIndex].push(drawText(x + 3, rowTop - 10 - lineIndex * 7, line, rowFontSize));
        });
      }
      x += tableWidths[columnIndex];
    });
    rowTop -= rowHeight;
    pages[pageIndex].push(`0.86 G 0.35 w ${margin} ${rowTop} m ${pageWidth - margin} ${rowTop} l S\n`);
    rowIndex += 1;
  });

  if (options.rows.length === 0) {
    pages[0].push(
      '0.12 0.16 0.22 rg\n',
      drawText(margin + 4, rowTop - 12, 'No hay facturas para los filtros seleccionados.', 8),
    );
  }

  const totalPages = pages.length;
  pages.forEach((commands, index) => {
    const header = makePageHeader(
      options.title,
      `${options.filterLabel} (${options.rows.length} facturas)`,
      options.searchTerm,
      options.generatedAt,
    );
    commands.unshift(header);
    if (index === totalPages - 1) {
      commands.push(`0.95 g ${margin} 26 ${pageWidth - margin * 2} 20 re f\n0.08 0.16 0.28 rg\n`);
      commands.push(drawText(margin + 8, 33, `Total en lista: ${options.totalFiltered}`, 7));
      commands.push('0.66 0.12 0.16 rg\n');
      commands.push(drawText(margin + 225, 33, `Saldo pendiente global: ${options.totalPendingGlobal}`, 7));
    }
    commands.push('0.32 0.36 0.43 rg\n');
    commands.push(drawText(pageWidth - margin - 55, 20, `Página ${index + 1} de ${totalPages}`, 7));
  });

  return makePdf(pages, options.logoJpeg);
};
