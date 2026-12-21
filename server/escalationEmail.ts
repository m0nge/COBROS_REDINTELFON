import nodemailer from 'nodemailer';
import {
  buildEscalationSystemUrl,
  createInactiveEscalationEmailHtml,
  createInactiveEscalationEmailSubject,
  createInactiveEscalationEmailText,
  getEscalationAdminEmail,
  type EscalationCountry,
} from '../shared/escalationEmail.js';
import { loadDailyReportLogo } from './dailyManagementReports.js';

export interface SendInactiveEscalationEmailParams {
  country: EscalationCountry;
  agentName: string;
  clientCode: string;
  clientName: string;
  justification: string;
  debtAmount: number;
  daysArrears: number;
  escalatedAt?: string;
}

export interface EscalationEmailResult {
  sent: boolean;
  to: string;
  reason?: string;
}

function getSmtpConfig() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const rawPort = String(process.env.SMTP_PORT || '').trim();
  const port = rawPort ? Number(rawPort) : 587;
  const user = String(process.env.SMTP_USER || '').trim();
  const password = String(process.env.SMTP_PASSWORD || process.env.SMTP_PASS || '').trim();
  if (!host || !Number.isInteger(port) || port <= 0 || !user || !password) {
    return null;
  }
  return {
    host,
    port,
    user,
    password,
    from: String(process.env.SMTP_FROM || '').trim() || user,
  };
}

export async function sendInactiveEscalationEmail(
  params: SendInactiveEscalationEmailParams,
): Promise<EscalationEmailResult> {
  const to = getEscalationAdminEmail(params.country);
  const smtp = getSmtpConfig();
  if (!smtp) {
    return { sent: false, to, reason: 'SMTP_NOT_CONFIGURED' };
  }

  const appBaseUrl = String(
    process.env.APP_URL
    || process.env.PUBLIC_APP_URL
    || process.env.VITE_APP_URL
    || '',
  ).trim();
  const systemUrl = buildEscalationSystemUrl(params.country, params.clientCode, appBaseUrl || undefined);
  const logoBuffer = await loadDailyReportLogo().catch(() => null);
  const emailInput = {
    ...params,
    systemUrl,
    hasLogoCid: Boolean(logoBuffer),
  };

  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    auth: { user: smtp.user, pass: smtp.password },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  try {
    await transport.sendMail({
      from: smtp.from,
      to,
      subject: createInactiveEscalationEmailSubject(emailInput),
      text: createInactiveEscalationEmailText(emailInput),
      html: createInactiveEscalationEmailHtml(emailInput),
      attachments: logoBuffer
        ? [{ filename: 'red_logo.jpg', content: logoBuffer, cid: 'red-cobranza-logo' }]
        : undefined,
    });
    return { sent: true, to };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'SMTP_SEND_FAILED';
    console.error('Failed to send inactive escalation email:', message);
    return { sent: false, to, reason: message };
  } finally {
    transport.close();
  }
}
