import nodemailer from 'nodemailer';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  createDailyReportEmailHtml,
  type DailyReportCountry,
  type DailyReportRow,
} from '../shared/dailyManagementReport.js';
import { getElSalvadorDateKey } from './managementDates.js';
import { supabaseRestRequest } from './supabaseAuth.js';

const REPORT_RECIPIENTS = [
  { email: 'mdcastillo@red.com.sv', country: 'SV', cc: ['lfarela@red.com.sv', 'jjimenez@red.com.sv', 'fespinal@red.com.sv'] },
  { email: 'nbarahona@red.com.sv', country: 'SV', cc: ['lfarela@red.com.sv', 'jjimenez@red.com.sv', 'fespinal@red.com.sv'] },
  { email: 'mfsandoval@red.com.gt', country: 'GT', cc: ['emendez@red.com.sv', 'jjimenez@red.com.sv'] },
  { email: 'kreyna@red.com.gt', country: 'GT', cc: ['emendez@red.com.sv', 'jjimenez@red.com.sv'] },
] as const;
const DELIVERY_RETRY_DELAY_MS = 15 * 60 * 1000;
const DELIVERY_CLAIM_STALE_MS = 30 * 60 * 1000;

function smtpTransport() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT);
  const user = process.env.SMTP_USER;
  const password = process.env.SMTP_PASSWORD;
  if (!host || !Number.isInteger(port) || port <= 0 || !user || !password) {
    throw new Error('SMTP_CONFIGURATION_INCOMPLETE');
  }
  return {
    from: process.env.SMTP_FROM || user,
    transport: nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass: password },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    }),
  };
}

function previousElSalvadorDateKey(date = new Date()): string {
  const today = getElSalvadorDateKey(date);
  const [year, month, day] = today.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1, 12)).toISOString().slice(0, 10);
}

function dateAtSevenElSalvadorUtc(dateKey: string): number {
  const [year, month, day] = dateKey.split('-').map(Number);
  return Date.UTC(year, month - 1, day, 13, 0, 0);
}

export function nextDailyManagementReportDelayMs(now = new Date()): number {
  const today = getElSalvadorDateKey(now);
  let nextRun = dateAtSevenElSalvadorUtc(today);
  if (nextRun <= now.getTime()) nextRun += 24 * 60 * 60 * 1000;
  return Math.max(1000, nextRun - now.getTime());
}

function reportRows(value: unknown): DailyReportRow[] | null {
  if (!Array.isArray(value)) return null;
  const validClassifications = new Set(['valid', 'invalid', 'unmanaged']);
  const rows: DailyReportRow[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const row = candidate as Record<string, unknown>;
    if (!validClassifications.has(String(row.classification || ''))) return null;
    rows.push({
      turnNumber: Number(row.turnNumber) || 0,
      clientCode: String(row.clientCode || ''),
      clientName: String(row.clientName || ''),
      classification: row.classification as DailyReportRow['classification'],
      managementType: String(row.managementType || ''),
      channel: String(row.channel || ''),
      promiseDate: String(row.promiseDate || ''),
      amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
      daysArrears: row.daysArrears === null || row.daysArrears === undefined ? null : Number(row.daysArrears),
      comment: String(row.comment || ''),
    });
  }
  return rows;
}

function dateLabel(dateKey: string, country: DailyReportCountry): string {
  return new Intl.DateTimeFormat(country === 'SV' ? 'es-SV' : 'es-GT', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${dateKey}T12:00:00Z`));
}

export async function runDailyManagementReports(now = new Date()) {
  const reportDate = previousElSalvadorDateKey(now);
  const recipientEmails = REPORT_RECIPIENTS.map((recipient) => recipient.email);
  const agentParams = new URLSearchParams({
    select: 'id,email,nombre,pais',
    email: `in.(${recipientEmails.join(',')})`,
    rol: 'eq.agente',
    estado: 'eq.activo',
    limit: '10',
  });
  const { body: agentRows } = await supabaseRestRequest(`agentes?${agentParams.toString()}`);
  if (!Array.isArray(agentRows)) throw new Error('DAILY_REPORT_AGENT_LOOKUP_INVALID');

  const activeAgents = new Map<string, { id: string; country: string }>(
    agentRows.map((agent: Record<string, unknown>) => [
      String(agent.email || '').trim().toLowerCase(),
      { id: String(agent.id || ''), country: String(agent.pais || '') },
    ]),
  );
  const activeIds = [...new Set([...activeAgents.values()].map((agent) => agent.id).filter(Boolean))];
  if (activeIds.length === 0) throw new Error('DAILY_REPORT_AGENTS_NOT_FOUND');

  const reportParams = new URLSearchParams({
    select: 'agente_id,fecha,pais,nombre_agente,filas,enviado_en',
    fecha: `eq.${reportDate}`,
    agente_id: `in.(${activeIds.join(',')})`,
    limit: '20',
  });
  const { body: reportRowsResult } = await supabaseRestRequest(`reportes_agenda_diaria?${reportParams.toString()}`);
  if (!Array.isArray(reportRowsResult)) throw new Error('DAILY_REPORT_SNAPSHOT_LOOKUP_INVALID');
  const reportsByAgentId = new Map<string, Record<string, unknown>>(
    reportRowsResult.map((report: Record<string, unknown>) => [String(report.agente_id || ''), report]),
  );

  const { transport, from } = smtpTransport();
  const logoPath = fileURLToPath(new URL('../public/red_logo.jpg', import.meta.url));
  const logo = await readFile(logoPath);
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  try {
    for (const recipient of REPORT_RECIPIENTS) {
      const agentId = activeAgents.get(recipient.email);
      const report = agentId ? reportsByAgentId.get(agentId.id) : undefined;
      if (!agentId || !report || report.enviado_en) {
        skipped += 1;
        if (!report) console.warn(`[daily report] No agenda snapshot for ${recipient.email} on ${reportDate}.`);
        continue;
      }
      if (agentId.country !== recipient.country || report.pais !== recipient.country) {
        skipped += 1;
        console.error(`[daily report] Country mismatch for ${recipient.email}; delivery skipped.`);
        continue;
      }
      const rows = reportRows(report.filas);
      if (!rows) {
        skipped += 1;
        console.error(`[daily report] Invalid agenda snapshot for ${recipient.email} on ${reportDate}.`);
        continue;
      }
      const country = recipient.country;
      const agentName = String(report.nombre_agente || recipient.email);
      const subject = `Reporte diario de cobranza · ${country === 'SV' ? 'El Salvador' : 'Guatemala'} · ${dateLabel(reportDate, country)}`;
      const html = createDailyReportEmailHtml({ dateKey: reportDate, rows }, { agentName, country });
      const claimTime = new Date();
      const claimTimeIso = claimTime.toISOString();
      const staleClaimParams = new URLSearchParams({
        agente_id: `eq.${agentId.id}`,
        fecha: `eq.${reportDate}`,
        enviado_en: 'is.null',
        procesando_en: `lt.${new Date(claimTime.getTime() - DELIVERY_CLAIM_STALE_MS).toISOString()}`,
      });
      await supabaseRestRequest(`reportes_agenda_diaria?${staleClaimParams.toString()}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ procesando_en: null }),
      });
      const claimParams = new URLSearchParams({
        agente_id: `eq.${agentId.id}`,
        fecha: `eq.${reportDate}`,
        enviado_en: 'is.null',
        procesando_en: 'is.null',
      });
      const { body: claimRows } = await supabaseRestRequest(`reportes_agenda_diaria?${claimParams.toString()}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ procesando_en: claimTimeIso }),
      });
      if (!Array.isArray(claimRows) || claimRows.length === 0) {
        skipped += 1;
        continue;
      }
      try {
        await transport.sendMail({
          from,
          to: recipient.email,
          cc: [...recipient.cc],
          subject,
          text: `Reporte diario de cobranza de ${agentName} · ${reportDate}. Gestiones: ${rows.length}.`,
          html,
          attachments: [{ filename: 'red_logo.jpg', content: logo, cid: 'red-logo' }],
        });
        const updateParams = new URLSearchParams({
          agente_id: `eq.${agentId.id}`,
          fecha: `eq.${reportDate}`,
          enviado_en: 'is.null',
          procesando_en: `eq.${claimTimeIso}`,
        });
        await supabaseRestRequest(`reportes_agenda_diaria?${updateParams.toString()}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            enviado_en: new Date().toISOString(),
            procesando_en: null,
          }),
        });
        sent += 1;
        console.info(`[daily report] Sent ${reportDate} to ${recipient.email}.`);
      } catch (error) {
        const releaseParams = new URLSearchParams({
          agente_id: `eq.${agentId.id}`,
          fecha: `eq.${reportDate}`,
          enviado_en: 'is.null',
          procesando_en: `eq.${claimTimeIso}`,
        });
        await supabaseRestRequest(`reportes_agenda_diaria?${releaseParams.toString()}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ procesando_en: null }),
        }).catch(() => undefined);
        failed += 1;
        const code = error instanceof Error ? error.message : 'UNKNOWN_ERROR';
        console.error(`[daily report] Delivery failed for ${recipient.email}: ${/^[A-Z0-9_:-]+$/.test(code) ? code : 'UNKNOWN_ERROR'}.`);
      }
    }
  } finally {
    transport.close();
  }
  return { reportDate, sent, skipped, failed };
}

export function startDailyManagementReportJob() {
  try {
    smtpTransport().transport.close();
  } catch {
    console.error('[daily report] Scheduler disabled: SMTP configuration is incomplete.');
    return () => undefined;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const runAndSchedule = async () => {
    if (stopped) return;
    let shouldRetry = false;
    try {
      const result = await runDailyManagementReports();
      console.info(`[daily report] Run complete for ${result.reportDate}: ${result.sent} sent, ${result.skipped} skipped, ${result.failed} failed.`);
      shouldRetry = result.failed > 0;
    } catch (error) {
      const code = error instanceof Error ? error.message : 'UNKNOWN_ERROR';
      console.error(`[daily report] Run failed: ${/^[A-Z0-9_:-]+$/.test(code) ? code : 'UNKNOWN_ERROR'}.`);
      shouldRetry = true;
    }
    if (stopped) return;
    timer = setTimeout(
      runAndSchedule,
      shouldRetry ? DELIVERY_RETRY_DELAY_MS : nextDailyManagementReportDelayMs(),
    );
  };

  const today = getElSalvadorDateKey();
  const sevenAmToday = dateAtSevenElSalvadorUtc(today);
  timer = setTimeout(runAndSchedule, Date.now() >= sevenAmToday ? 1000 : nextDailyManagementReportDelayMs());
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
