import { supabaseRestRequest } from './supabaseAuth.js';

export async function closeOpenEscalationsForClient(clientId: string, context?: any): Promise<void> {
  const params = new URLSearchParams({
    cliente_id: `eq.${clientId}`,
    estado: 'not.eq.Cerrado',
  });
  await supabaseRestRequest(
    `escalaciones_criticas?${params}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ estado: 'Cerrado' }),
    },
    context,
  );
}
