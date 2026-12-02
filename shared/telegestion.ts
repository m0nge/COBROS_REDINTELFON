export const TELEGESTION_TIPIFICATIONS = [
  { code: '209', label: 'ACUERDO CUMPLIDO' },
  { code: '207', label: 'ACUERDO DE PAGO' },
  { code: '208', label: 'ACUERDO NO CUMPLIDO' },
  { code: '415', label: 'ACUERDO POR EMERGENCIA COVID-19' },
  { code: '304', label: 'AJUSTES PENDIENTES' },
  { code: '412', label: 'CAMBIO FACT POR ESTRUCTURA / MONTOS –GOB VIP -' },
  { code: '411', label: 'CAMBIO FACT POR F. DE EMISION –GOB-' },
  { code: '101', label: 'CLIENTE AL DIA' },
  { code: '406', label: 'CLIENTE DE BAJA' },
  { code: '409', label: 'CLIENTE FALLECIDO' },
  { code: '408', label: 'CLIENTE FUERA DEL PAIS' },
  { code: '204', label: 'CONTACTO SIN LOGRAR PROMESA DE PAGO' },
  { code: '400', label: 'ENVIO CARTA # 1' },
  { code: '401', label: 'ENVIO CARTA # 2' },
  { code: '402', label: 'ENVIO CARTA # 3' },
  { code: '403', label: 'ENVIO CARTA # 4' },
  { code: '103', label: 'ILOCALIZABLE' },
  { code: '102', label: 'MENSAJE CON TERCERO' },
  { code: '214', label: 'NEGOCIANDO PAGO' },
  { code: '100', label: 'NO CONTACTADO' },
  { code: '303', label: 'NO RECIBIO FACTURA' },
  { code: '414', label: 'OTROS' },
  { code: '305', label: 'PAGO MAL APLICADO' },
  { code: '306', label: 'PAGO NO APLICADO' },
  { code: '206', label: 'PAGO PARCIAL' },
  { code: '413', label: 'PAGO REALIZADO' },
  { code: '205', label: 'PAGO TELEFONICO' },
  { code: '410', label: 'PENDIENTE FIRMA CONTRATO    -GOB-' },
  { code: '212', label: 'PENDIENTE PAGO DE QUEDAN' },
  { code: '210', label: 'PENDIENTE TRAMITE ORDEN DE COMPRA' },
  { code: '407', label: 'PROBLEMA ECONOMICO' },
  { code: '405', label: 'PROCESO DE BAJA' },
  { code: '202', label: 'PROMESA CUMPLIDA' },
  { code: '200', label: 'PROMESA DE PAGO' },
  { code: '201', label: 'PROMESA NO CUMPLIDA' },
  { code: '302', label: 'RECLAMO COBERTURA' },
  { code: '300', label: 'RECLAMO FACTURA DE EQUIPOS / ACCESORIOS' },
  { code: '301', label: 'RECLAMO FACTURA DE SERVICIOS' },
  { code: '213', label: 'SALDOS PENDIENTES POR CANJE' },
  { code: '416', label: 'SIN ACUERDO POR EMERGENCIA COVID-19' },
  { code: '203', label: 'SIN VOLUNTAD DE PAGO' },
  { code: '104', label: 'SMS AVISO' },
  { code: '211', label: 'TRAMITE DE QUEDAN' },
  { code: '404', label: 'VISITA GESTOR' },
] as const;

/** Fecha, monto y comprobante: the payment already happened. */
export const PAID_TIPIFICATION_CODES = new Set(['202', '205', '206', '209', '413']);
/** Fecha y monto de la promesa. 404 (visita gestor) only when it was managed. */
export const PROMISE_TIPIFICATION_CODES = new Set(['200', '207', '214', '304', '404', '411', '412', '415']);
/** Saved once and the client never returns to the agent's lists. */
export const PERMANENT_CLOSE_TIPIFICATION_CODES = new Set(['405', '406', '409']);
/** Saved and the client leaves the lists for the rest of the month. */
export const CURRENT_CLIENT_TIPIFICATION_CODES = new Set(['101']);
/** No reschedule: the client goes to the admin and leaves the agent's lists. */
export const ESCALATE_TIPIFICATION_CODES = new Set(['103', '203']);

export type TelegestionOutcome = 'payment' | 'promise' | 'reschedule' | 'close' | 'escalate';

function isManaged(managed: unknown): boolean {
  const value = String(managed ?? '').trim().toUpperCase();
  return value === 'S' || value === 'SI' || value === 'SÍ';
}

/**
 * What a tipification asks for. Any code saved as "no gestionado" (no contact)
 * is always a reschedule chosen by the agent.
 */
export function telegestionOutcome(code: string, managed: unknown): TelegestionOutcome | null {
  if (!isKnownTelegestionTipification(code)) return null;
  if (!isManaged(managed)) return 'reschedule';
  if (PAID_TIPIFICATION_CODES.has(code)) return 'payment';
  if (PROMISE_TIPIFICATION_CODES.has(code)) return 'promise';
  if (PERMANENT_CLOSE_TIPIFICATION_CODES.has(code) || CURRENT_CLIENT_TIPIFICATION_CODES.has(code)) return 'close';
  if (ESCALATE_TIPIFICATION_CODES.has(code)) return 'escalate';
  return 'reschedule';
}

/** Default answer to "¿Gestionado?" when a tipification is chosen. */
export function defaultManagedForTipification(code: string): 'S' | 'N' {
  return telegestionOutcome(code, 'S') === 'reschedule' ? 'N' : 'S';
}

export function isPromiseTipificationCode(code: string, managed: unknown = 'S'): boolean {
  return telegestionOutcome(code, managed) === 'promise';
}

export function isPaidTipificationCode(code: string, managed: unknown = 'S'): boolean {
  return telegestionOutcome(code, managed) === 'payment';
}

export function getTelegestionTipificationLabel(code: string): string {
  return TELEGESTION_TIPIFICATIONS.find((option) => option.code === code)?.label || '';
}

export function isKnownTelegestionTipification(code: string): boolean {
  return TELEGESTION_TIPIFICATIONS.some((option) => option.code === code);
}

function normalizeSearch(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

export function filterTelegestionTipifications(query: string) {
  const term = normalizeSearch(query);
  if (!term) return [...TELEGESTION_TIPIFICATIONS];
  return TELEGESTION_TIPIFICATIONS.filter((option) =>
    option.code.includes(term) || normalizeSearch(option.label).includes(term),
  );
}

export interface GestionFormFields {
  promise: boolean;
  payment: boolean;
  reschedule: boolean;
  close: boolean;
  escalate: boolean;
}

/** Create and edit use the same fields for a tipification and "gestionado" answer. */
export function gestionFieldsForTipification(code: string, managed: unknown = 'S'): GestionFormFields | null {
  const outcome = telegestionOutcome(code, managed);
  if (!outcome) return null;
  return {
    promise: outcome === 'promise',
    payment: outcome === 'payment',
    reschedule: outcome === 'reschedule',
    close: outcome === 'close',
    escalate: outcome === 'escalate',
  };
}
