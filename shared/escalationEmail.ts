export type EscalationCountry = 'SV' | 'GT';

export const ESCALATION_ADMIN_EMAIL_BY_COUNTRY: Record<EscalationCountry, string> = {
  GT: 'emendez@red.com.sv',
  SV: 'fespinal@red.com.sv',
};

export const DEFAULT_SYSTEM_APP_URL = 'https://cobranza.red.com.sv';

export interface InactiveEscalationEmailInput {
  country: EscalationCountry;
  agentName: string;
  clientCode: string;
  clientName: string;
  justification: string;
  debtAmount: number;
  daysArrears: number;
  escalatedAt?: string;
  systemUrl?: string;
  hasLogoCid?: boolean;
}

export function getEscalationAdminEmail(country: EscalationCountry): string {
  return ESCALATION_ADMIN_EMAIL_BY_COUNTRY[country];
}

export function buildEscalationSystemUrl(
  country: EscalationCountry,
  clientCode: string,
  baseUrl?: string,
): string {
  const cleanBase = String(baseUrl || DEFAULT_SYSTEM_APP_URL).trim().replace(/\/+$/, '') || DEFAULT_SYSTEM_APP_URL;
  const params = new URLSearchParams({
    tab: 'escalados',
    pais: country,
    cliente: String(clientCode || '').trim().toUpperCase(),
  });
  return `${cleanBase}/?${params.toString()}`;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTimeSv(iso?: string): string {
  const date = iso ? new Date(iso) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  return new Intl.DateTimeFormat('es-SV', {
    timeZone: 'America/El_Salvador',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(safeDate);
}

export function createInactiveEscalationEmailSubject(input: Pick<InactiveEscalationEmailInput, 'country' | 'clientCode' | 'clientName'>): string {
  const code = String(input.clientCode || '').trim().toUpperCase();
  const name = String(input.clientName || code).trim();
  return `[${input.country}] Cliente inactivo escalado: ${code} - ${name}`;
}

export function createInactiveEscalationEmailText(input: InactiveEscalationEmailInput): string {
  const currency = input.country === 'GT' ? 'Q' : '$';
  const countryLabel = input.country === 'GT' ? 'Guatemala' : 'El Salvador';
  const url = input.systemUrl || buildEscalationSystemUrl(input.country, input.clientCode);
  return [
    `${input.agentName} te ha escalado el cliente inactivo ${input.clientName} (${input.clientCode}).`,
    '',
    `País: ${countryLabel} (${input.country})`,
    `Deuda: ${currency}${Number(input.debtAmount || 0).toFixed(2)}`,
    `Días de mora: ${Math.max(0, Math.round(Number(input.daysArrears) || 0))}`,
    `Fecha: ${formatDateTimeSv(input.escalatedAt)}`,
    '',
    'Justificación del gestor:',
    input.justification,
    '',
    `Ir a ver en el sistema: ${url}`,
  ].join('\n');
}

export function createInactiveEscalationEmailHtml(input: InactiveEscalationEmailInput): string {
  const currency = input.country === 'GT' ? 'Q' : '$';
  const countryLabel = input.country === 'GT' ? 'Guatemala (GT)' : 'El Salvador (SV)';
  const systemUrl = input.systemUrl || buildEscalationSystemUrl(input.country, input.clientCode);
  const formattedDebt = `${currency}${Number(input.debtAmount || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
  const safeDays = Math.max(0, Math.round(Number(input.daysArrears) || 0));
  const formattedDate = formatDateTimeSv(input.escalatedAt);
  const logoHtml = input.hasLogoCid
    ? `<img src="cid:red-cobranza-logo" alt="RED INTELFON" style="height:38px;width:auto;display:block;border-radius:8px;" />`
    : `<div style="display:inline-block;padding:6px 12px;border-radius:8px;background:#dc2626;color:#ffffff;font-weight:800;font-size:13px;letter-spacing:0.06em;">RED COBRANZA</div>`;

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(createInactiveEscalationEmailSubject(input))}</title>
</head>
<body style="margin:0;padding:0;background-color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#0f172a;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 18px 40px rgba(2,6,23,0.35);">
          <tr>
            <td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 60%,#7f1d1d 100%);padding:24px 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td align="left" valign="middle">${logoHtml}</td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:5px 11px;border-radius:999px;background:rgba(245,158,11,0.18);border:1px solid rgba(251,191,36,0.45);color:#fde68a;font-size:11px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;">
                      Cliente inactivo escalado
                    </span>
                  </td>
                </tr>
              </table>
              <h1 style="margin:18px 0 6px 0;font-size:20px;line-height:1.35;color:#ffffff;font-weight:800;">
                ${escapeHtml(input.agentName)} te ha escalado el cliente ${escapeHtml(input.clientName)}
              </h1>
              <p style="margin:0;font-size:13px;color:#cbd5e1;">
                Código <strong style="color:#ffffff;">${escapeHtml(input.clientCode)}</strong> · ${escapeHtml(countryLabel)} · ${escapeHtml(formattedDate)}
              </p>
            </td>
          </tr>

          <tr>
            <td style="padding:26px 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;border-spacing:8px 0;margin:0 -8px 20px -8px;">
                <tr>
                  <td width="33%" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;">
                    <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;">Cliente</div>
                    <div style="margin-top:4px;font-size:14px;font-weight:800;color:#0f172a;font-family:monospace;">${escapeHtml(input.clientCode)}</div>
                  </td>
                  <td width="33%" style="background:#fef2f2;border:1px solid #fecaca;border-radius:12px;padding:12px 14px;">
                    <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#b91c1c;">Deuda</div>
                    <div style="margin-top:4px;font-size:14px;font-weight:800;color:#991b1b;">${escapeHtml(formattedDebt)}</div>
                  </td>
                  <td width="33%" style="background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:12px 14px;">
                    <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#b45309;">Mora</div>
                    <div style="margin-top:4px;font-size:14px;font-weight:800;color:#92400e;">${escapeHtml(safeDays)} días</div>
                  </td>
                </tr>
              </table>

              <div style="background:#f8fafc;border-left:4px solid #dc2626;border-top:1px solid #e2e8f0;border-right:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;border-radius:10px;padding:16px 18px;margin-bottom:24px;">
                <div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:#475569;margin-bottom:6px;">
                  Justificación del gestor
                </div>
                <div style="font-size:14px;line-height:1.55;color:#0f172a;white-space:pre-line;">
                  ${escapeHtml(input.justification)}
                </div>
              </div>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(systemUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 28px;border-radius:10px;background:#2563eb;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;box-shadow:0 6px 16px rgba(37,99,235,0.3);">
                      Ir a ver en el sistema &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin:20px 0 0 0;font-size:12px;line-height:1.5;color:#64748b;text-align:center;">
                Este cliente inactivo ya fue retirado de la lista del gestor y quedó asignado a tu bandeja de <strong>Clientes escalados</strong>.
              </p>
            </td>
          </tr>

          <tr>
            <td style="background:#f1f5f9;padding:14px 28px;border-top:1px solid #e2e8f0;text-align:center;font-size:11px;color:#64748b;">
              Sistema de Cobranza Inteligente · RED INTELFON
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
