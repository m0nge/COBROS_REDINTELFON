import nodemailer from 'nodemailer';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  createDailyReportEmailHtml,
  type DailyReportCountry,
  type DailyReportRow,
} from '../shared/dailyManagementReport.js';
import { getElSalvadorDateKey } from './managementDates.js';
import { ApiAuthError, supabaseRestRequest } from './supabaseAuth.js';

const REPORT_RECIPIENTS = [
  { email: 'mdcastillo@red.com.sv', country: 'SV', cc: ['lfarela@red.com.sv', 'jjimenez@red.com.sv', 'fespinal@red.com.sv'] },
  { email: 'nbarahona@red.com.sv', country: 'SV', cc: ['lfarela@red.com.sv', 'jjimenez@red.com.sv', 'fespinal@red.com.sv'] },
  { email: 'mfsandoval@red.com.gt', country: 'GT', cc: ['emendez@red.com.sv', 'jjimenez@red.com.sv'] },
  { email: 'kreyna@red.com.gt', country: 'GT', cc: ['emendez@red.com.sv', 'jjimenez@red.com.sv'] },
] as const;
const REPORT_BACKFILL_DAYS = 7;
const DELIVERY_RETRY_DELAY_MS = 15 * 60 * 1000;
const DELIVERY_CLAIM_STALE_MS = 30 * 60 * 1000;

function smtpTransport() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const rawPort = String(process.env.SMTP_PORT || '').trim();
  const port = rawPort ? Number(rawPort) : 587;
  const user = String(process.env.SMTP_USER || '').trim();
  const password = String(process.env.SMTP_PASSWORD || process.env.SMTP_PASS || '').trim();
  const missing: string[] = [];
  if (!host) missing.push('SMTP_HOST');
  if (!Number.isInteger(port) || port <= 0) missing.push('SMTP_PORT');
  if (!user) missing.push('SMTP_USER');
  if (!password) missing.push('SMTP_PASSWORD');
  if (missing.length > 0) {
    throw new Error(`SMTP_CONFIGURATION_INCOMPLETE:${missing.join(',')}`);
  }
  return {
    from: String(process.env.SMTP_FROM || '').trim() || user,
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

export async function loadDailyReportLogo(): Promise<Buffer | null> {
  const candidates = [
    new URL('../dist/red_logo.jpg', import.meta.url),
    new URL('../public/red_logo.jpg', import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      return await readFile(fileURLToPath(candidate));
    } catch {
      // Try next candidate path.
    }
  }
  return null;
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
      outsideAgenda: row.outsideAgenda === true,
    });
  }
  return rows;
}

function elSalvadorDayRange(dateKey: string): { from: string; to: string } {
  const [year, month, day] = dateKey.split('-').map(Number);
  const start = Date.UTC(year, month - 1, day, 6);
  return {
    from: new Date(start).toISOString(),
    to: new Date(start + 24 * 60 * 60 * 1000).toISOString(),
  };
}

function shiftDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days, 12)).toISOString().slice(0, 10);
}

export function getPendingDailyManagementReportDates(
  reportDate: string,
  snapshots: Array<{ fecha: string; enviado_en?: unknown }>,
  ledgerDates: string[] = [],
): string[] {
  const oldestDate = shiftDateKey(reportDate, -(REPORT_BACKFILL_DAYS - 1));
  const snapshotByDate = new Map(snapshots.map((snapshot) => [snapshot.fecha, snapshot]));
  const pendingDates = new Set<string>();
  const isInWindow = (date: string) => date >= oldestDate && date <= reportDate;

  snapshots.forEach((snapshot) => {
    if (isInWindow(snapshot.fecha) && !snapshot.enviado_en) pendingDates.add(snapshot.fecha);
  });
  if (!snapshotByDate.has(reportDate)) pendingDates.add(reportDate);
  ledgerDates.forEach((date) => {
    if (isInWindow(date) && !snapshotByDate.get(date)?.enviado_en) pendingDates.add(date);
  });

  return [...pendingDates].sort();
}

function managementReportRow(record: Record<string, unknown>): DailyReportRow | null {
  const client = Array.isArray(record.clientes) ? record.clientes[0] : record.clientes;
  if (!client || typeof client !== 'object') return null;
  const clientRow = client as Record<string, unknown>;
  const clientCode = String(clientRow.codigo || '').trim();
  if (!clientCode) return null;
  const values = record.valores_dinamicos && typeof record.valores_dinamicos === 'object'
    ? record.valores_dinamicos as Record<string, unknown>
    : {};
  const agreement = String(record.acuerdo || '');
  const agreementLower = agreement.trim().toLocaleLowerCase();
  const contact = String(record.contacto_exitoso || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase();
  const amount = Number(record.monto_comprometido ?? values.promiseAmount ?? values.paymentAmount);
  const deadlineDate = String(record.fecha_limite_pago || values.deadlineDate || values.promiseDate || '');
  const isPromise = agreementLower === 'promesa de pago' || agreementLower === 'negociación de cuotas';
  const isPayment = agreementLower === 'pago realizado' || values.paymentOutcome === 'payment_received';
  const isValidPromise = isPromise
    && record.validacion_exitosa !== false
    && contact === 'si'
    && Boolean(deadlineDate)
    && amount > 0;
  const isValidPayment = isPayment
    && record.validacion_exitosa !== false
    && values.estado === 'Resuelto'
    && (
      values.summaryOnly === true
      || Boolean(values.paymentDate && values.paymentEvidencePath)
    );
  return {
    turnNumber: 0,
    clientCode,
    clientName: String(clientRow.nombre || clientCode),
    classification: isValidPromise || isValidPayment ? 'valid' : 'invalid',
    managementType: agreement,
    channel: String(record.tipo_gestion || ''),
    promiseDate: deadlineDate,
    amount: Number.isFinite(amount) ? amount : null,
    daysArrears: null,
    comment: String(record.observaciones || ''),
    callRoundLabel: String(values.callRoundLabel || ''),
  };
}

export function mergeLedgerRows(
  assignedRows: DailyReportRow[],
  managementRows: DailyReportRow[],
): DailyReportRow[] {
  const latestByCode = new Map<string, DailyReportRow>();
  for (const row of managementRows) {
    latestByCode.set(row.clientCode.trim().toUpperCase(), row);
  }

  const rows: DailyReportRow[] = assignedRows.map((assigned) => {
    const code = assigned.clientCode.trim().toUpperCase();
    const management = latestByCode.get(code);
    if (assigned.managementType.trim().toLocaleLowerCase() === 'escalado') {
      latestByCode.delete(code);
      return { ...assigned, outsideAgenda: false };
    }
    if (!management) {
      return {
        ...assigned,
        classification: 'unmanaged' as const,
        managementType: '',
        channel: '',
        promiseDate: '',
        amount: null,
        comment: '',
      };
    }
    latestByCode.delete(code);
    return {
      ...assigned,
      ...management,
      turnNumber: assigned.turnNumber,
      outsideAgenda: false,
      daysArrears: assigned.daysArrears,
      balance: assigned.balance,
      callRoundLabel: assigned.callRoundLabel || management.callRoundLabel,
    };
  });

  for (const management of latestByCode.values()) {
    rows.push({
      ...management,
      turnNumber: rows.length + 1,
      outsideAgenda: true,
    });
  }
  return rows;
}

function safeErrorCode(error: unknown): string {
  if (error instanceof ApiAuthError) {
    const reference = error.message.match(/Referencia:\s*([A-Z0-9_:-]+)/)?.[1];
    return reference ? `${error.code}:${reference}` : error.code;
  }
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z0-9_:,-]+$/.test(message)) return message;
  const parts: string[] = [];
  if (error && typeof error === 'object') {
    if ('code' in error && /^[A-Z0-9_:-]+$/i.test(String(error.code || ''))) {
      parts.push(String(error.code).toUpperCase());
    }
    if ('responseCode' in error && Number.isInteger(Number(error.responseCode))) {
      parts.push(`SMTP_${Number(error.responseCode)}`);
    }
    if ('command' in error && /^[A-Z0-9_-]+$/i.test(String(error.command || ''))) {
      parts.push(String(error.command).toUpperCase());
    }
  }
  if (parts.length > 0) return parts.join(':');
  const name = error instanceof Error ? error.name : '';
  return /^[A-Z][A-Za-z0-9]*$/.test(name) ? name.toUpperCase() : 'UNKNOWN_ERROR';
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
  const oldestDate = shiftDateKey(reportDate, -(REPORT_BACKFILL_DAYS - 1));
  const oldestRange = elSalvadorDayRange(oldestDate);
  const reportRange = elSalvadorDayRange(reportDate);
  const recipientEmailSet = new Set(
    REPORT_RECIPIENTS.map((recipient) => recipient.email.trim().toLowerCase()),
  );
  const agentParams = new URLSearchParams({
    select: 'id,email,nombre,pais',
    rol: 'eq.agente',
    estado: 'eq.activo',
    limit: '200',
  });
  const { body: agentRows } = await supabaseRestRequest(`agentes?${agentParams.toString()}`);
  if (!Array.isArray(agentRows)) throw new Error('DAILY_REPORT_AGENT_LOOKUP_INVALID');

  const activeAgents = new Map<string, { id: string; country: string; name: string }>(
    agentRows
      .filter((agent: Record<string, unknown>) =>
        recipientEmailSet.has(String(agent.email || '').trim().toLowerCase()),
      )
      .map((agent: Record<string, unknown>) => [
        String(agent.email || '').trim().toLowerCase(),
        {
          id: String(agent.id || ''),
          country: String(agent.pais || ''),
          name: String(agent.nombre || '').trim(),
        },
      ]),
  );
  const activeIds = [...new Set([...activeAgents.values()].map((agent) => agent.id).filter(Boolean))];
  if (activeIds.length === 0) throw new Error('DAILY_REPORT_AGENTS_NOT_FOUND');

  const reportParams = new URLSearchParams({
    select: 'agente_id,fecha,pais,nombre_agente,filas,enviado_en,procesando_en',
    agente_id: `in.(${activeIds.join(',')})`,
    order: 'fecha.asc,agente_id.asc',
    limit: '1000',
  });
  reportParams.append('fecha', `gte.${oldestDate}`);
  reportParams.append('fecha', `lte.${reportDate}`);
  const { body: reportRowsResult } = await supabaseRestRequest(`reportes_agenda_diaria?${reportParams.toString()}`);
  if (!Array.isArray(reportRowsResult)) throw new Error('DAILY_REPORT_SNAPSHOT_LOOKUP_INVALID');
  const reportsByAgentDate = new Map<string, Record<string, unknown>>();
  const snapshotsByAgentId = new Map<string, Array<{ fecha: string; enviado_en?: unknown }>>();
  for (const report of reportRowsResult as Record<string, unknown>[]) {
    const agentId = String(report.agente_id || '');
    const date = String(report.fecha || '').slice(0, 10);
    if (!agentId || !date) continue;
    reportsByAgentDate.set(`${agentId}:${date}`, report);
    const snapshots = snapshotsByAgentId.get(agentId) || [];
    snapshots.push({ fecha: date, enviado_en: report.enviado_en });
    snapshotsByAgentId.set(agentId, snapshots);
  }

  const managementParams = new URLSearchParams({
    select: 'agente_id,tipo_gestion,contacto_exitoso,acuerdo,fecha_limite_pago,monto_comprometido,observaciones,valores_dinamicos,validacion_exitosa,created_at,clientes!inner(codigo,nombre,pais)',
    agente_id: `in.(${activeIds.join(',')})`,
    and: `(created_at.gte.${oldestRange.from},created_at.lt.${reportRange.to})`,
    order: 'created_at.asc,id.asc',
    limit: '1000',
  });
  const managementRowsResult: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += 1000) {
    managementParams.set('offset', String(offset));
    const { body } = await supabaseRestRequest(`bitacora_gestiones?${managementParams.toString()}`);
    if (!Array.isArray(body)) throw new Error('DAILY_REPORT_MANAGEMENT_LOOKUP_INVALID');
    managementRowsResult.push(...body as Record<string, unknown>[]);
    if (body.length < 1000) break;
  }

  const managementRowsByAgentDate = new Map<string, DailyReportRow[]>();
  const managementDatesByAgent = new Map<string, Set<string>>();
  const countryByAgentId = new Map([...activeAgents.values()].map((agent) => [agent.id, agent.country]));
  for (const record of managementRowsResult as Record<string, unknown>[]) {
    const agentId = String(record.agente_id || '');
    const row = managementReportRow(record);
    const client = Array.isArray(record.clientes) ? record.clientes[0] : record.clientes;
    const clientCountry = client && typeof client === 'object'
      ? String((client as Record<string, unknown>).pais || '')
      : '';
    if (!row || countryByAgentId.get(agentId) !== clientCountry) continue;
    const createdAt = new Date(String(record.created_at || ''));
    if (Number.isNaN(createdAt.getTime())) continue;
    const date = getElSalvadorDateKey(createdAt);
    const key = `${agentId}:${date}`;
    const agentRows = managementRowsByAgentDate.get(key) || [];
    agentRows.push(row);
    managementRowsByAgentDate.set(key, agentRows);
    const dates = managementDatesByAgent.get(agentId) || new Set<string>();
    dates.add(date);
    managementDatesByAgent.set(agentId, dates);
  }

  const reportDatesByAgent = new Map<string, string[]>();
  for (const { id: agentId } of activeAgents.values()) {
    reportDatesByAgent.set(
      agentId,
      getPendingDailyManagementReportDates(
        reportDate,
        snapshotsByAgentId.get(agentId) || [],
        [...(managementDatesByAgent.get(agentId) || [])],
      ),
    );
  }

  const { transport, from } = smtpTransport();
  const logo = await loadDailyReportLogo();
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  try {
    for (const recipient of REPORT_RECIPIENTS) {
      const agent = activeAgents.get(recipient.email);
      if (!agent) {
        skipped += 1;
        continue;
      }
      for (const date of reportDatesByAgent.get(agent.id) || []) {
        const report = reportsByAgentDate.get(`${agent.id}:${date}`);
        if (report?.enviado_en) {
          skipped += 1;
          continue;
        }
        if (agent.country !== recipient.country || (report && report.pais !== recipient.country)) {
          skipped += 1;
          console.error(`[daily report] Country mismatch for ${recipient.email}; delivery skipped.`);
          continue;
        }
        const assignedRows = report ? reportRows(report.filas) : [];
        if (!assignedRows) {
          skipped += 1;
          console.error(`[daily report] Invalid agenda snapshot for ${recipient.email} on ${date}.`);
          continue;
        }
        const ledgerRows = managementRowsByAgentDate.get(`${agent.id}:${date}`) || [];
        const rows = mergeLedgerRows(assignedRows, ledgerRows);
        if (rows.length === 0) {
          skipped += 1;
          if (!report) console.warn(`[daily report] No agenda snapshot or managements for ${recipient.email} on ${date}.`);
          continue;
        }
        const country = recipient.country;
        const agentName = String(report?.nombre_agente || agent.name || recipient.email);
        const subject = `Reporte diario de cobranza · ${country === 'SV' ? 'El Salvador' : 'Guatemala'} · ${dateLabel(date, country)}`;
        const html = createDailyReportEmailHtml({ dateKey: date, rows }, { agentName, country });
        await supabaseRestRequest('reportes_agenda_diaria?on_conflict=agente_id,fecha', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({
            agente_id: agent.id,
            fecha: date,
            pais: country,
            nombre_agente: agentName,
            filas: rows,
            actualizado_en: new Date().toISOString(),
          }),
        });
        const claimTime = new Date();
        const claimTimeIso = claimTime.toISOString();
        const staleClaimParams = new URLSearchParams({
          agente_id: `eq.${agent.id}`,
          fecha: `eq.${date}`,
          enviado_en: 'is.null',
          procesando_en: `lt.${new Date(claimTime.getTime() - DELIVERY_CLAIM_STALE_MS).toISOString()}`,
        });
        await supabaseRestRequest(`reportes_agenda_diaria?${staleClaimParams.toString()}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ procesando_en: null }),
        });
        const claimParams = new URLSearchParams({
          agente_id: `eq.${agent.id}`,
          fecha: `eq.${date}`,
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
            text: `Reporte diario de cobranza de ${agentName} · ${date}. Gestiones: ${rows.length}.`,
            html,
            ...(logo ? { attachments: [{ filename: 'red_logo.jpg', content: logo, cid: 'red-logo' }] } : {}),
          });
          const updateParams = new URLSearchParams({
            agente_id: `eq.${agent.id}`,
            fecha: `eq.${date}`,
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
          console.info(`[daily report] Sent ${date} to ${recipient.email}.`);
        } catch (error) {
          const releaseParams = new URLSearchParams({
            agente_id: `eq.${agent.id}`,
            fecha: `eq.${date}`,
            enviado_en: 'is.null',
            procesando_en: `eq.${claimTimeIso}`,
          });
          await supabaseRestRequest(`reportes_agenda_diaria?${releaseParams.toString()}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ procesando_en: null }),
          }).catch(() => undefined);
          failed += 1;
          console.error(`[daily report] Delivery failed for ${recipient.email}: ${safeErrorCode(error)}.`);
        }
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
  } catch (error) {
    console.error(`[daily report] Scheduler disabled: ${safeErrorCode(error)}.`);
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
      console.error(`[daily report] Run failed: ${safeErrorCode(error)}.`);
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
