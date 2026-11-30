import {
  authenticateAgentRequest,
  respondAuthError,
  getSapPortfolioAssignmentRows,
} from '../server/supabaseAuth.js';

function toClientAgent(row: any) {
  return {
    id: row.id,
    authId: row.auth_id || null,
    name: row.nombre,
    email: row.email,
    phone: row.telefono || '',
    pbxExtension: row.extension_pbx || '',
    country: row.pais,
    role: row.rol,
    status: row.estado,
    avatarUrl: row.avatar_url || '',
    effectivenessRate: row.tasa_efectividad == null ? null : Number(row.tasa_efectividad),
    assignedCount: 0,
    managedCount: 0,
    pendingCount: 0,
  };
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (String(req.method || '').toUpperCase() !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const context = await authenticateAgentRequest(req);
    const portfolio = await getSapPortfolioAssignmentRows(context.agent.pais, context);

    if (context.agent.rol !== 'admin') {
      const ownCodes = new Set(
        portfolio.assignments
          .filter((row) => row.agente_id === context.agent.id)
          .map((row) => row.codigo_cliente),
      );
      return res.status(200).json({
        success: true,
        agents: [toClientAgent(context.agent)],
        fixedAssignments: portfolio.assignments.filter((row) => ownCodes.has(row.codigo_cliente)),
        lastSync: portfolio.lastSync,
      });
    }

    return res.status(200).json({
      success: true,
      agents: portfolio.agents.map(toClientAgent),
      fixedAssignments: portfolio.assignments,
      lastSync: portfolio.lastSync,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('SAP_')) {
      return res.status(error.message === 'SAP_NOT_CONFIGURED' ? 503 : 502)
        .json({ success: false, error: error.message });
    }
    return respondAuthError(res, error);
  }
}
