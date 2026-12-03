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

const REPORT_AGENT_EMAILS = new Set([
  'mdcastillo@red.com.sv',
  'nbarahona@red.com.sv',
  'mfsandoval@red.com.gt',
  'kreyna@red.com.gt',
]);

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
    if (
      !Number.isInteger(Number(row.turnNumber))
      || (amount !== null && !Number.isFinite(amount))
      || (daysArrears !== null && !Number.isFinite(daysArrears))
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
    });
  }
  return rows;
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (String(req.method || '').toUpperCase() !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const context = await authenticateAgentRequest(req);
    const email = String(context.agent.email || '').trim().toLowerCase();
    if (context.agent.rol !== 'agente' || !REPORT_AGENT_EMAILS.has(email)) {
      return res.status(403).json({ success: false, error: 'DAILY_REPORT_AGENT_NOT_ALLOWED' });
    }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    const dateKey = text(body.dateKey, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || dateKey !== getElSalvadorDateKey()) {
      return res.status(422).json({ success: false, error: 'INVALID_REPORT_DATE' });
    }
    const rows = normalizeRows(body.rows);
    if (!rows) return res.status(422).json({ success: false, error: 'INVALID_REPORT_ROWS' });

    await supabaseRestRequest('reportes_agenda_diaria?on_conflict=agente_id,fecha', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        agente_id: context.agent.id,
        fecha: dateKey,
        pais: context.agent.pais,
        nombre_agente: context.agent.nombre,
        filas: rows,
        actualizado_en: new Date().toISOString(),
      }),
    }, context);

    return res.status(200).json({ success: true, dateKey, rows: rows.length });
  } catch (error) {
    return respondAuthError(res, error);
  }
}
