import {
  getElSalvadorDateKey,
} from '../managementDates.js';
import {
  authenticateAgentRequest,
  respondAuthError,
  supabaseRestRequest,
} from '../supabaseAuth.js';
import type {
  DailyReportClassification,
  DailyReportRow,
} from '../../shared/dailyManagementReport.js';
import { mergeDailyReportRows } from '../../shared/dailyManagementReport.js';

function text(value: unknown, maxLength: number): string {
  return String(value ?? '').trim().slice(0, maxLength);
}

function normalizeRows(value: unknown): DailyReportRow[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const rows: DailyReportRow[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const row = candidate as Record<string, unknown>;
    const classification = text(row.classification, 20) as DailyReportClassification;
    if (!['valid', 'invalid', 'unmanaged'].includes(classification)) return null;
    const amount = row.amount === null || row.amount === '' || row.amount === undefined
      ? null
      : Number(row.amount);
    const daysArrears = row.daysArrears === null || row.daysArrears === '' || row.daysArrears === undefined
      ? null
      : Number(row.daysArrears);
    const balance = row.balance === null || row.balance === '' || row.balance === undefined
      ? null
      : Number(row.balance);
    if (
      !Number.isInteger(Number(row.turnNumber))
      || !text(row.clientCode, 40)
      || (amount !== null && !Number.isFinite(amount))
      || (daysArrears !== null && !Number.isFinite(daysArrears))
      || (balance !== null && !Number.isFinite(balance))
    ) return null;
    rows.push({
      turnNumber: Number(row.turnNumber),
      clientCode: text(row.clientCode, 40),
      clientName: text(row.clientName, 255),
      classification,
      managementType: text(row.managementType, 120),
      channel: text(row.channel, 80),
      promiseDate: text(row.promiseDate, 20),
      amount,
      daysArrears,
      comment: text(row.comment, 2000),
      callRoundLabel: text(row.callRoundLabel, 120),
      balance,
      outsideAgenda: row.outsideAgenda === true,
    });
  }
  return rows;
}

function isValidDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function snapshotPath(agentId: string, dateKey: string): string {
  const params = new URLSearchParams({
    select: 'filas',
    agente_id: `eq.${agentId}`,
    fecha: `eq.${dateKey}`,
    limit: '1',
  });
  return `reportes_agenda_diaria?${params.toString()}`;
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  const method = String(req.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const context = await authenticateAgentRequest(req);
    if (context.agent.rol !== 'agente') {
      return res.status(403).json({ success: false, error: 'DAILY_REPORT_AGENT_NOT_ALLOWED' });
    }
    if (method === 'GET') {
      const dateKey = text(req.query?.dateKey, 10);
      if (!isValidDateKey(dateKey)) {
        return res.status(422).json({ success: false, error: 'INVALID_REPORT_DATE' });
      }
      const { body } = await supabaseRestRequest(
        snapshotPath(context.agent.id, dateKey),
        { method: 'GET' },
        context,
      );
      const snapshot = Array.isArray(body) ? body[0] : undefined;
      const rows = snapshot ? normalizeRows(snapshot.filas) : [];
      if (!rows) return res.status(502).json({ success: false, error: 'INVALID_SAVED_REPORT_ROWS' });
      return res.status(200).json({ success: true, dateKey, rows });
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    const dateKey = text(body.dateKey, 10);
    if (!isValidDateKey(dateKey) || dateKey !== getElSalvadorDateKey()) {
      return res.status(422).json({ success: false, error: 'INVALID_REPORT_DATE' });
    }
    const rows = normalizeRows(body.rows);
    if (!rows) return res.status(422).json({ success: false, error: 'INVALID_REPORT_ROWS' });

    const existingResult = await supabaseRestRequest(
      snapshotPath(context.agent.id, dateKey),
      { method: 'GET' },
      context,
    );
    const existingSnapshot = Array.isArray(existingResult.body) ? existingResult.body[0] : undefined;
    const existingRows = existingSnapshot ? normalizeRows(existingSnapshot.filas) : [];
    if (!existingRows) {
      return res.status(502).json({ success: false, error: 'INVALID_SAVED_REPORT_ROWS' });
    }
    const mergedRows = mergeDailyReportRows(existingRows, rows);
    await supabaseRestRequest('reportes_agenda_diaria?on_conflict=agente_id,fecha', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        agente_id: context.agent.id,
        fecha: dateKey,
        pais: context.agent.pais,
        nombre_agente: context.agent.nombre,
        filas: mergedRows,
        actualizado_en: new Date().toISOString(),
      }),
    }, context);

    return res.status(200).json({ success: true, dateKey, rows: mergedRows });
  } catch (error) {
    return respondAuthError(res, error);
  }
}
