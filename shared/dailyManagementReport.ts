export type DailyReportCountry = 'SV' | 'GT';
export type DailyReportClassification = 'valid' | 'invalid' | 'unmanaged';

export interface DailyReportRow {
  turnNumber: number;
  clientCode: string;
  clientName: string;
  classification: DailyReportClassification;
  managementType: string;
  channel: string;
  promiseDate: string;
  amount: number | null;
  daysArrears: number | null;
  comment: string;
}

export interface DailyReportSnapshot {
  dateKey: string;
  rows: DailyReportRow[];
}

export interface DailyReportMetadata {
  agentName: string;
  country: DailyReportCountry;
}

export function getDailyReportMetrics(rows: DailyReportRow[]) {
  const assigned = rows.length;
  const valid = rows.filter((row) => row.classification === 'valid').length;
  const invalid = rows.filter((row) => row.classification === 'invalid').length;
  const unmanaged = rows.filter((row) => row.classification === 'unmanaged').length;
  const managed = valid + invalid;

  return {
    assigned,
    managed,
    valid,
    invalid,
    unmanaged,
    compliance: assigned > 0 ? Number(((managed / assigned) * 100).toFixed(1)) : 0,
  };
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatReportDate(dateKey: string, country: DailyReportCountry): string {
  const date = new Date(`${dateKey}T12:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return dateKey;
  return new Intl.DateTimeFormat(country === 'SV' ? 'es-SV' : 'es-GT', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function formatShortDate(dateKey: string): string {
  const match = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : dateKey;
}

function formatAmount(amount: number | null, country: DailyReportCountry): string {
  if (amount === null || !Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat(country === 'SV' ? 'es-SV' : 'es-GT', {
    style: 'currency',
    currency: country === 'SV' ? 'USD' : 'GTQ',
    minimumFractionDigits: 2,
  }).format(amount);
}

function classificationLabel(classification: DailyReportClassification): string {
  if (classification === 'valid') return 'Válida';
  if (classification === 'invalid') return 'No válida';
  return 'Sin gestión';
}

function classificationColor(classification: DailyReportClassification): string {
  if (classification === 'valid') return '#a7f3d0';
  if (classification === 'invalid') return '#fcd34d';
  return '#bfdbfe';
}

export function createDailyReportEmailHtml(
  snapshot: DailyReportSnapshot,
  metadata: DailyReportMetadata,
): string {
  const metrics = getDailyReportMetrics(snapshot.rows);
  const dateLabel = formatReportDate(snapshot.dateKey, metadata.country);
  const countryLabel = metadata.country === 'SV' ? 'El Salvador' : 'Guatemala';
  const statCards = [
    { label: 'Asignadas', value: metrics.assigned, color: '#bfdbfe' },
    { label: 'Gestionadas', value: metrics.managed, color: '#c4b5fd' },
    { label: 'Válidas', value: metrics.valid, color: '#6ee7b7' },
    { label: 'No válidas', value: metrics.invalid, color: '#fcd34d' },
    { label: 'No gestionadas', value: metrics.unmanaged, color: '#93c5fd' },
    { label: 'Cumplimiento', value: `${metrics.compliance}%`, color: '#67e8f9' },
  ];
  const cardRows = [statCards.slice(0, 3), statCards.slice(3)];
  const cardsHtml = cardRows.map((cardRow) => `
    <tr>
      ${cardRow.map((card) => `
        <td width="33.33%" valign="top" style="padding:5px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#303846;border:1px solid #465164;border-radius:8px;">
            <tr><td style="padding:11px 12px 4px;color:#b8c2d2;font:700 10px Arial,sans-serif;text-transform:uppercase;letter-spacing:.06em;">${escapeHtml(card.label)}</td></tr>
            <tr><td style="padding:0 12px 11px;color:${card.color};font:700 24px Arial,sans-serif;">${escapeHtml(card.value)}</td></tr>
          </table>
        </td>
      `).join('')}
    </tr>
  `).join('');

  const tableRows = snapshot.rows.map((row, index) => {
    const rowBackground = index % 2 === 0 ? '#252d39' : '#202733';
    const managementType = row.managementType || (row.classification === 'unmanaged' ? 'Sin gestión' : 'Gestión registrada');
    const managementTypeHtml = `
      <span style="color:#f1f5f9;font-weight:700;">${escapeHtml(managementType)}</span>
      <br><span style="color:${classificationColor(row.classification)};font-size:10px;">${escapeHtml(classificationLabel(row.classification))}${row.channel ? ` · ${escapeHtml(row.channel)}` : ''}</span>
    `;
    return `
      <tr style="background:${rowBackground};">
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#dbeafe;font:12px Arial,sans-serif;white-space:nowrap;">${escapeHtml(row.clientCode)}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#f1f5f9;font:12px Arial,sans-serif;">${escapeHtml(row.clientName)}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#d2dae5;font:12px Arial,sans-serif;white-space:nowrap;">${escapeHtml(formatShortDate(snapshot.dateKey))}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;font:12px Arial,sans-serif;">${managementTypeHtml}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#d2dae5;font:12px Arial,sans-serif;white-space:nowrap;">${escapeHtml(row.promiseDate ? formatShortDate(row.promiseDate) : '—')}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#f1f5f9;font:12px Arial,sans-serif;white-space:nowrap;text-align:right;">${escapeHtml(formatAmount(row.amount, metadata.country))}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#d2dae5;font:12px Arial,sans-serif;white-space:nowrap;text-align:center;">${row.daysArrears === null ? '—' : escapeHtml(row.daysArrears)}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #3b4554;color:#d2dae5;font:12px Arial,sans-serif;min-width:150px;overflow-wrap:anywhere;">${escapeHtml(row.comment || '—')}</td>
      </tr>
    `;
  }).join('');

  const emptyRow = `
    <tr><td colspan="8" style="padding:20px;color:#cbd5e1;text-align:center;font:13px Arial,sans-serif;">
      No hay turnos asignados para esta fecha.
    </td></tr>
  `;

  return `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reporte diario de cobranza</title></head>
<body style="margin:0;padding:20px;background:#151a22;color:#f1f5f9;font-family:Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:1100px;margin:0 auto;background:#1c2430;border:1px solid #394354;border-radius:12px;overflow:hidden;">
    <tr>
      <td style="padding:15px 20px;background:#2457a6;border-bottom:1px solid #3b70c4;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td width="48" valign="middle"><img src="cid:red-logo" width="36" height="36" alt="RED" style="display:block;width:36px;height:36px;border-radius:50%;"></td>
            <td valign="middle" style="color:#fff;font:700 16px Arial,sans-serif;">Cumplimiento Diario · Cobranza Inteligente<br><span style="font:12px Arial,sans-serif;color:#dbeafe;">${escapeHtml(metadata.agentName)} · ${escapeHtml(countryLabel)}</span></td>
            <td align="right" valign="middle" style="color:#dbeafe;font:700 11px Arial,sans-serif;">RED INTELFON</td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 20px 10px;">
        <div style="color:#aebbd0;font:12px Arial,sans-serif;">Reporte de gestiones del ${escapeHtml(dateLabel)}</div>
        <h1 style="margin:6px 0 4px;color:#fff;font:700 22px Arial,sans-serif;">Reporte diario de cobranza</h1>
        <div style="color:#b8c2d2;font:13px Arial,sans-serif;">${escapeHtml(metadata.agentName)} · ${escapeHtml(countryLabel)} · ${escapeHtml(snapshot.dateKey)}</div>
      </td>
    </tr>
    <tr>
      <td style="padding:4px 15px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${cardsHtml}</table>
      </td>
    </tr>
    <tr>
      <td style="padding:4px 20px 16px;color:#9eabc0;font:11px Arial,sans-serif;">
        ${metrics.managed} de ${metrics.assigned} asignadas con gestión · Cumplimiento = (válidas + no válidas) ÷ asignadas.
      </td>
    </tr>
    <tr>
      <td style="padding:0 15px 18px;">
        <div style="padding:0 5px 9px;color:#f1f5f9;font:700 14px Arial,sans-serif;">Detalle de gestiones · ${snapshot.rows.length} turnos</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #465164;">
          <thead>
            <tr style="background:#394353;">
              <th align="left" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Código</th>
              <th align="left" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Cliente</th>
              <th align="left" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Fecha de gestión</th>
              <th align="left" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Tipo de gestión</th>
              <th align="left" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Fecha de promesa</th>
              <th align="right" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Monto</th>
              <th align="center" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Mora</th>
              <th align="left" style="padding:9px 8px;color:#e2e8f0;font:700 10px Arial,sans-serif;">Comentario</th>
            </tr>
          </thead>
          <tbody>${tableRows || emptyRow}</tbody>
        </table>
      </td>
    </tr>
    <tr><td style="padding:12px 20px;background:#171e28;border-top:1px solid #394354;color:#8491a5;font:10px Arial,sans-serif;">Mensaje automático · Reporte de la jornada anterior</td></tr>
  </table>
</body>
</html>`;
}
