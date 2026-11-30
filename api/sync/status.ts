import { authenticateAgentRequest, respondAuthError } from '../../server/supabaseAuth.js';
import { getDailySapCobrosSyncStatus } from '../../server/dailySapCobrosSync.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (String(req.method || '').toUpperCase() !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const { agent } = await authenticateAgentRequest(req);
    const status = getDailySapCobrosSyncStatus(agent.pais);
    const syncLog = status
      ? [
        status.state === 'success'
          ? `SAP sincronizó ${status.clients} clientes de ${agent.pais}.`
          : status.state === 'running'
            ? `Sincronización de SAP en curso para ${agent.pais}.`
            : `La última sincronización de SAP falló (${status.error || 'ERROR'}).`,
        status.state === 'success'
          ? `${status.assigned} asignados y ${status.unassigned} sin gestor en SAP.`
          : '',
        status.warning
          ? 'La lectura SAN no se completó; se conserva el último saldo verificado.'
          : '',
      ].filter(Boolean)
      : ['La sincronización diaria está programada para las 00:05, hora de El Salvador.'];
    return res.status(200).json({
      success: true,
      isSyncing: status?.state === 'running',
      scheduled: true,
      schedule: 'Diaria a las 00:05 (America/El_Salvador)',
      scheduleLabel: 'Diaria · 00:05 SV',
      lastSync: status?.lastSync || null,
      syncState: status?.state || 'not_started',
      pais: agent.pais,
      syncLog,
    });
  } catch (error) {
    return respondAuthError(res, error);
  }
}
