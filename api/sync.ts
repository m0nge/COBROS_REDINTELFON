import { authenticateAgentRequest, respondAuthError } from '../server/supabaseAuth.js';
import { runSapCobrosCountrySync } from '../server/dailySapCobrosSync.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (String(req.method || '').toUpperCase() !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    const { agent } = await authenticateAgentRequest(req);
    const result = await runSapCobrosCountrySync(agent.pais, true);
    return res.status(200).json({
      success: true,
      pais: result.country,
      lastSync: result.lastSync,
      counts: {
        sv: result.country === 'SV' ? result.clients : 0,
        gt: result.country === 'GT' ? result.clients : 0,
      },
      sanWarning: result.sanWarning,
    });
  } catch (error) {
    if (error instanceof Error && 'status' in error) return respondAuthError(res, error);
    return res.status(502).json({ success: false, error: 'SAP_SYNC_FAILED' });
  }
}
