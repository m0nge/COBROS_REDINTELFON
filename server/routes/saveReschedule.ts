import {
  ApiAuthError,
  assertAgentClientAccess,
  assertAgentCountryAccess,
  authenticateAgentRequest,
  respondAuthError,
  supabaseRestRequest,
} from '../supabaseAuth.js';
import { getElSalvadorDateKey, isValidFutureRescheduleDate } from '../managementDates.js';
import { isBusinessDayOfMonth } from '../../src/utils/moraLogic.js';

type Country = 'SV' | 'GT';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHANNELS = new Map([
  ['llamada', 'Llamada'],
  ['whatsapp', 'WhatsApp'],
  ['script mensaje', 'WhatsApp'],
  ['email', 'Email'],
  ['correo', 'Email'],
  ['visita', 'Visita'],
]);

function text(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function validDate(value: unknown): string | null {
  const date = text(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function parseBody(body: unknown): Record<string, unknown> | null {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (String(req.method || '').toUpperCase() !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const context = await authenticateAgentRequest(req);
    if (context.agent.rol !== 'agente') {
      throw new ApiAuthError('Solo un gestor puede guardar esta reprogramación.', 403, 'AGENT_REQUIRED');
    }
    const body = parseBody(req.body);
    if (!body) return res.status(400).json({ success: false, error: 'INVALID_JSON' });

    const country = text(body.pais, 2).toUpperCase() as Country;
    const clientCode = text(body.codigo_cliente, 80).toUpperCase();
    const requestId = text(body.request_id, 80);
    const scheduledForDate = validDate(body.fecha_agenda);
    const rescheduleDate = validDate(body.fecha_reprogramacion);
    const channel = CHANNELS.get(text(body.tipo_gestion, 40).toLowerCase());
    const reason = text(body.motivo) || 'Reprogramado por agente';
    const callRound = Number(body.numero_llamada);

    if (country !== 'SV' && country !== 'GT') {
      return res.status(400).json({ success: false, error: 'INVALID_COUNTRY' });
    }
    assertAgentCountryAccess(context, country);
    await assertAgentClientAccess(context, country, clientCode);
    if (
      !clientCode
      || !UUID_PATTERN.test(requestId)
      || !scheduledForDate
      || !rescheduleDate
      || !channel
      || !Number.isInteger(callRound)
      || callRound < 1
    ) {
      return res.status(400).json({ success: false, error: 'INVALID_RESCHEDULE_FIELDS' });
    }

    const todayKey = getElSalvadorDateKey();
    const [year, month, day] = rescheduleDate.split('-').map(Number);
    if (
      !isValidFutureRescheduleDate(rescheduleDate, todayKey)
      || !isBusinessDayOfMonth(year, month - 1, day)
    ) {
      throw new ApiAuthError('La reprogramación debe ser en un día hábil futuro.', 422, 'INVALID_RESCHEDULE_DATE');
    }

    const clientParams = new URLSearchParams({
      select: 'id',
      pais: `eq.${country}`,
      codigo: `eq.${clientCode}`,
      limit: '1',
    });
    const { body: clients } = await supabaseRestRequest(`clientes?${clientParams}`, {}, context);
    const client = Array.isArray(clients) ? clients[0] : null;
    if (!client?.id) {
      throw new ApiAuthError('No se encontró el cliente en la cartera.', 404, 'CLIENT_NOT_FOUND');
    }

    const duplicateParams = new URLSearchParams({
      select: 'id',
      agente_id: `eq.${context.agent.id}`,
      cliente_id: `eq.${client.id}`,
      'valores_dinamicos->>localAuditId': `eq.${requestId}`,
      limit: '1',
    });
    const { body: existing } = await supabaseRestRequest(
      `bitacora_gestiones?${duplicateParams}`,
      {},
      context,
    );
    if (!Array.isArray(existing)) throw new Error('RESCHEDULE_LOOKUP_INVALID');
    if (existing[0]?.id) {
      return res.status(200).json({ success: true, id: String(existing[0].id), alreadySaved: true });
    }

    const dynamicValues = {
      estado: 'Reprogramado',
      localAuditId: requestId,
      scheduledForDate,
      periodMonth: scheduledForDate.slice(0, 7),
      rescheduleDate,
      scheduledDate: rescheduleDate,
      callRoundLabel: `${callRound}ª Llamada (Reprogramada)`,
      rescheduleReason: reason,
      source: 'management-review',
    };
    const { body: inserted } = await supabaseRestRequest('bitacora_gestiones', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        cliente_id: client.id,
        agente_id: context.agent.id,
        tipo_gestion: channel,
        contacto_exitoso: 'Si',
        acuerdo: 'Sin Acuerdo',
        duracion_llamada_segundos: null,
        fecha_limite_pago: null,
        monto_comprometido: 0,
        observaciones: `Reprogramación: ${reason}`,
        validacion_llamada_30s: channel === 'Llamada' ? null : true,
        validacion_campos_completos: true,
        validacion_acuerdo_valido: true,
        validacion_exitosa: true,
        valores_dinamicos: dynamicValues,
      }),
    }, context);
    const saved = Array.isArray(inserted) ? inserted[0] : null;
    if (!saved?.id) {
      throw new ApiAuthError(
        'La base de datos no confirmó la reprogramación. No se actualizó la lista.',
        502,
        'RESCHEDULE_WRITE_NOT_CONFIRMED',
      );
    }
    return res.status(200).json({ success: true, id: String(saved.id) });
  } catch (error) {
    return respondAuthError(res, error);
  }
}
