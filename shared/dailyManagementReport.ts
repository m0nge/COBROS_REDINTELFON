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
  callRoundLabel?: string;
  balance?: number | null;
  outsideAgenda?: boolean;
}

export interface DailyReportSnapshot {
  dateKey: string;
  rows: DailyReportRow[];
}

function normalizedClientCode(row: DailyReportRow): string {
  return row.clientCode.trim().toUpperCase();
}

function isOutsideAgendaRow(row: DailyReportRow): boolean {
  return row.outsideAgenda === true
    || (
      row.classification !== 'unmanaged'
      && !(Number(row.daysArrears) > 0)
    );
}

function isInactiveFillerRow(row: DailyReportRow): boolean {
  return String(row.callRoundLabel || '').toLowerCase().includes('inactiva');
}

export function mergeDailyReportRows(
  existingRows: DailyReportRow[],
  incomingRows: DailyReportRow[],
  target = 40,
): DailyReportRow[] {
  const incomingByCode = new Map(
    incomingRows
      .map((row) => [normalizedClientCode(row), row] as const)
      .filter(([code]) => Boolean(code)),
  );
  const assignedRows: DailyReportRow[] = [];
  const deferredInactiveRows: DailyReportRow[] = [];
  const outsideRows: DailyReportRow[] = [];
  const seenCodes = new Set<string>();

  for (const existing of existingRows) {
    const code = normalizedClientCode(existing);
    if (!code || seenCodes.has(code)) continue;
    const incoming = incomingByCode.get(code);
    const row = incoming
      ? { ...incoming, turnNumber: existing.turnNumber }
      : existing;
    incomingByCode.delete(code);
    const mergedRow = {
      ...row,
      outsideAgenda: existing.outsideAgenda === true || incoming?.outsideAgenda === true,
      daysArrears: Number(existing.daysArrears) > 0 ? existing.daysArrears : row.daysArrears,
      balance: Number(existing.daysArrears) > 0 && existing.balance !== undefined
        ? existing.balance
        : row.balance,
    };
    const wasEligibleAtAssignment = Number(existing.daysArrears) > 0
      || existing.classification !== 'unmanaged';
    const isCurrentlyEligible = Number(mergedRow.daysArrears) > 0
      || mergedRow.classification !== 'unmanaged';
    if (
      !wasEligibleAtAssignment
      && !isCurrentlyEligible
    ) continue;
    seenCodes.add(code);
    const preservedRow = {
      ...mergedRow,
      turnNumber: existing.turnNumber,
      callRoundLabel: existing.callRoundLabel || row.callRoundLabel,
    };
    if (isOutsideAgendaRow(preservedRow)) {
      outsideRows.push({ ...preservedRow, outsideAgenda: true });
    } else if (isInactiveFillerRow(preservedRow) && preservedRow.classification === 'unmanaged') {
      deferredInactiveRows.push({ ...preservedRow, outsideAgenda: false });
    } else if (assignedRows.length >= Math.max(0, target)) {
      outsideRows.push({ ...preservedRow, outsideAgenda: true });
    } else {
      assignedRows.push({ ...preservedRow, outsideAgenda: false });
    }
  }

  const incomingActive: DailyReportRow[] = [];
  const incomingInactive: DailyReportRow[] = [];
  for (const row of incomingRows) {
    const code = normalizedClientCode(row);
    if (!code || seenCodes.has(code)) continue;
    if (
      row.classification === 'unmanaged'
      && !(Number(row.daysArrears) > 0)
    ) continue;
    seenCodes.add(code);
    if (isInactiveFillerRow(row) && row.classification === 'unmanaged') {
      incomingInactive.push(row);
    } else {
      incomingActive.push(row);
    }
  }

  const lowestMoraInactive = [...incomingInactive, ...deferredInactiveRows].sort((left, right) => {
    const leftMora = Number(left.daysArrears) || Number.POSITIVE_INFINITY;
    const rightMora = Number(right.daysArrears) || Number.POSITIVE_INFINITY;
    if (leftMora !== rightMora) return leftMora - rightMora;
    const leftBalance = Number(left.balance) || 0;
    const rightBalance = Number(right.balance) || 0;
    if (leftBalance !== rightBalance) return rightBalance - leftBalance;
    return normalizedClientCode(left).localeCompare(normalizedClientCode(right));
  });

  for (const row of [...incomingActive, ...lowestMoraInactive]) {
    const outsideAgenda = isOutsideAgendaRow(row)
      || assignedRows.length >= Math.max(0, target);
    if (outsideAgenda && row.classification === 'unmanaged') continue;
    if (outsideAgenda) outsideRows.push({ ...row, outsideAgenda: true });
    else assignedRows.push({ ...row, outsideAgenda: false });
  }

  return [...assignedRows, ...outsideRows].map((row, index) => ({
    ...row,
    turnNumber: index + 1,
  }));
}

export interface DailyReportMetadata {
  agentName: string;
  country: DailyReportCountry;
}

export function getDailyReportMetrics(rows: DailyReportRow[]) {
  const assignedRows = rows.filter((row) => row.outsideAgenda !== true);
  const assigned = assignedRows.length;
  const valid = assignedRows.filter((row) => row.classification === 'valid').length;
  const invalid = assignedRows.filter((row) => row.classification === 'invalid').length;
  const unmanaged = assignedRows.filter((row) => row.classification === 'unmanaged').length;
  const outsideAgenda = rows.filter((row) => row.outsideAgenda === true).length;
  const managed = valid + invalid;

  return {
    assigned,
    managed,
    valid,
    invalid,
    unmanaged,
    outsideAgenda,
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
  if (classification === 'valid') return '#8bd2a6';
  if (classification === 'invalid') return '#e6b05e';
  return '#adc5ff';
}

export function createDailyReportEmailHtml(
  snapshot: DailyReportSnapshot,
  metadata: DailyReportMetadata,
): string {
  const metrics = getDailyReportMetrics(snapshot.rows);
  const dateLabel = formatReportDate(snapshot.dateKey, metadata.country);
  const countryLabel = metadata.country === 'SV' ? 'El Salvador' : 'Guatemala';
  const compactCard = (label: string, value: number, borderColor: string) => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#4c5056;border:1px solid ${borderColor};border-radius:7px;">
      <tr><td style="padding:10px 12px 3px;color:#c3c8cf;font:700 10px Arial,sans-serif;text-transform:uppercase;letter-spacing:.06em;">${escapeHtml(label)}</td></tr>
      <tr><td style="padding:0 12px 10px;color:#f1f3f6;font:700 24px Arial,sans-serif;">${escapeHtml(value)}</td></tr>
    </table>
  `;
  const cardsHtml = `
    <tr>
      <td width="33.33%" valign="top" style="padding:5px;">
        ${compactCard('Asignadas', metrics.assigned, '#4778e8')}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="8" style="height:8px;font-size:0;line-height:8px;">&nbsp;</td></tr></table>
        ${compactCard('No gestionadas', metrics.unmanaged, '#c99642')}
      </td>
      <td width="33.33%" valign="top" style="padding:5px;">
        <table role="presentation" width="100%" height="142" cellpadding="0" cellspacing="0" border="0" style="height:142px;background:#4c5056;border:1px solid #32a875;border-radius:7px;">
          <tr><td style="padding:11px 12px 2px;color:#c3c8cf;font:700 10px Arial,sans-serif;text-transform:uppercase;letter-spacing:.06em;">Gestionadas</td></tr>
          <tr><td align="center" style="padding:0 12px 5px;color:#f1f3f6;font:700 38px Arial,sans-serif;">${escapeHtml(metrics.managed)}</td></tr>
          <tr>
            <td style="padding:0 10px 10px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #737980;">
                <tr>
                  <td width="50%" align="center" style="padding:8px 4px 4px;border-right:1px solid #737980;">
                    <div style="color:#c3c8cf;font:700 9px Arial,sans-serif;text-transform:uppercase;letter-spacing:.04em;">Válidas</div>
                    <div style="padding-top:2px;color:#8bd2a6;font:700 21px Arial,sans-serif;">${escapeHtml(metrics.valid)}</div>
                  </td>
                  <td width="50%" align="center" style="padding:8px 4px 4px;">
                    <div style="color:#c3c8cf;font:700 9px Arial,sans-serif;text-transform:uppercase;letter-spacing:.04em;">No válidas</div>
                    <div style="padding-top:2px;color:#e6b05e;font:700 21px Arial,sans-serif;">${escapeHtml(metrics.invalid)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
      <td width="33.33%" valign="top" style="padding:5px;">
        <table role="presentation" width="100%" height="142" cellpadding="0" cellspacing="0" border="0" style="height:142px;background:#4c5056;border:1px solid #4778e8;border-radius:7px;">
          <tr><td style="padding:11px 12px 2px;color:#c3c8cf;font:700 10px Arial,sans-serif;text-transform:uppercase;letter-spacing:.06em;">Cumplimiento</td></tr>
          <tr><td align="center" valign="middle" style="padding:0 12px 10px;">
            <div style="color:#9db9ff;font:700 38px Arial,sans-serif;">${metrics.compliance}%</div>
            <div style="padding-top:4px;color:#d0d3d8;font:11px Arial,sans-serif;">${metrics.managed} de ${metrics.assigned} asignadas con gestión</div>
          </td></tr>
        </table>
      </td>
    </tr>
  `;

  const tableRows = snapshot.rows.map((row, index) => {
    const rowBackground = index % 2 === 0 ? '#303030' : '#292929';
    const managementType = `${row.managementType || (row.classification === 'unmanaged' ? 'Sin gestión' : 'Gestión registrada')}${row.outsideAgenda ? ' · Fuera de agenda' : ''}`;
    const managementTypeHtml = `
      <span style="color:#f1f3f6;font-weight:700;">${escapeHtml(managementType)}</span>
      <br><span style="color:${classificationColor(row.classification)};font-size:10px;">${escapeHtml(classificationLabel(row.classification))}${row.channel ? ` · ${escapeHtml(row.channel)}` : ''}</span>
    `;
    return `
      <tr style="background:${rowBackground};">
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#dce5fa;font:12px Arial,sans-serif;white-space:nowrap;">${escapeHtml(row.clientCode)}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#f1f3f6;font:12px Arial,sans-serif;">${escapeHtml(row.clientName)}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#d7d9dd;font:12px Arial,sans-serif;white-space:nowrap;">${escapeHtml(formatShortDate(snapshot.dateKey))}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;font:12px Arial,sans-serif;">${managementTypeHtml}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#d7d9dd;font:12px Arial,sans-serif;white-space:nowrap;">${escapeHtml(row.promiseDate ? formatShortDate(row.promiseDate) : '—')}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#f1f3f6;font:12px Arial,sans-serif;white-space:nowrap;text-align:right;">${escapeHtml(formatAmount(row.amount, metadata.country))}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#d7d9dd;font:12px Arial,sans-serif;white-space:nowrap;text-align:center;">${row.daysArrears === null ? '—' : escapeHtml(row.daysArrears)}</td>
        <td style="padding:9px 8px;border-bottom:1px solid #666b72;color:#d7d9dd;font:12px Arial,sans-serif;min-width:150px;overflow-wrap:anywhere;">${escapeHtml(row.comment || '—')}</td>
      </tr>
    `;
  }).join('');

  const emptyRow = `
    <tr><td colspan="8" style="padding:20px;color:#d2d5da;text-align:center;font:13px Arial,sans-serif;">
      No hay turnos asignados para esta fecha.
    </td></tr>
  `;

  return `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reporte diario de cobranza</title></head>
<body style="margin:0;padding:20px;background:#272727;color:#f1f3f6;font-family:Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:1100px;margin:0 auto;background:#292929;border:1px solid #62676e;border-radius:10px;overflow:hidden;">
    <tr>
      <td style="padding:15px 20px;background:#2457a6;border-bottom:2px solid #6d95e6;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td width="48" valign="middle"><img src="cid:red-logo" width="36" height="36" alt="RED" style="display:block;width:36px;height:36px;border-radius:50%;"></td>
            <td valign="middle" style="color:#fff;font:700 16px Arial,sans-serif;">Cumplimiento Diario · Cobranza Inteligente<br><span style="font:12px Arial,sans-serif;color:#dce5fa;">${escapeHtml(metadata.agentName)} · ${escapeHtml(countryLabel)}</span></td>
            <td align="right" valign="middle" style="color:#dce5fa;font:700 11px Arial,sans-serif;">RED INTELFON</td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 20px 10px;">
        <div style="color:#c7cbd1;font:12px Arial,sans-serif;">Reporte de gestiones del ${escapeHtml(dateLabel)}</div>
        <h1 style="margin:6px 0 4px;color:#fff;font:700 22px Arial,sans-serif;">Reporte diario de cobranza</h1>
        <div style="color:#d0d3d8;font:13px Arial,sans-serif;">${escapeHtml(metadata.agentName)} · ${escapeHtml(countryLabel)} · ${escapeHtml(snapshot.dateKey)}</div>
      </td>
    </tr>
    <tr>
      <td style="padding:4px 15px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${cardsHtml}</table>
      </td>
    </tr>
    <tr>
      <td style="padding:4px 20px 16px;color:#c4c8ce;font:11px Arial,sans-serif;">
        ${metrics.managed} de ${metrics.assigned} asignadas con gestión · Cumplimiento = (válidas + no válidas) ÷ asignadas.
        ${metrics.outsideAgenda ? `<br>${metrics.outsideAgenda} gestiones registradas fuera de la agenda; se muestran en el detalle y no se cuentan para el cumplimiento.` : ''}
      </td>
    </tr>
    <tr>
      <td style="padding:0 15px 18px;">
        <div style="padding:0 5px 9px;color:#f1f3f6;font:700 14px Arial,sans-serif;">Detalle de gestiones · ${snapshot.rows.length} turnos</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #707780;">
          <thead>
            <tr style="background:#505761;">
              <th align="left" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Código</th>
              <th align="left" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Cliente</th>
              <th align="left" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Fecha de gestión</th>
              <th align="left" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Tipo de gestión</th>
              <th align="left" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Fecha de promesa</th>
              <th align="right" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Monto</th>
              <th align="center" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Mora</th>
              <th align="left" style="padding:9px 8px;color:#f1f3f6;font:700 10px Arial,sans-serif;">Comentario</th>
            </tr>
          </thead>
          <tbody>${tableRows || emptyRow}</tbody>
        </table>
      </td>
    </tr>
    <tr><td style="padding:12px 20px;background:#222;border-top:1px solid #565b62;color:#c2c6cc;font:10px Arial,sans-serif;">Mensaje automático · Reporte de la jornada anterior</td></tr>
  </table>
</body>
</html>`;
}
