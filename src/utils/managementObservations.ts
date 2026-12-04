import {
  getTelegestionTipificationLabel,
  telegestionOutcome,
} from '../../shared/telegestion';

export type ManagementObservationInput = {
  clientName: string;
  contactName?: string;
  channel: string;
  tipificationCode: string;
  currency: string;
  promiseAmount?: string;
  promiseDate?: string;
  paymentAmount?: string;
  paymentDate?: string;
  paymentMadeBy?: string;
  rescheduleDate?: string;
};

const NO_CUSTOMER_CONTACT_CODES = new Set(['100', '102', '103', '104', '400', '401', '402', '403']);
const OUTBOUND_MESSAGE_CODES = new Set(['104', '400', '401', '402', '403']);

export function hasNoCustomerContact(tipificationCode: string): boolean {
  return NO_CUSTOMER_CONTACT_CODES.has(tipificationCode);
}

function formatDate(value?: string): string {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}

function channelLabel(channel: string): string {
  switch (channel) {
    case 'Llamada':
      return 'teléfono';
    case 'WhatsApp':
    case 'Script Mensaje':
      return 'WhatsApp';
    case 'Email':
      return 'correo electrónico';
    case 'Microsoft Teams':
      return 'Microsoft Teams';
    case 'Visita':
      return 'visita';
    default:
      return channel || 'el canal seleccionado';
  }
}

function noContactAction(channel: string, clientName: string): string {
  switch (channel) {
    case 'Llamada':
      return `Se llamó a ${clientName}`;
    case 'WhatsApp':
    case 'Script Mensaje':
      return `Se envió un mensaje por WhatsApp a ${clientName}`;
    case 'Email':
      return `Se envió un correo a ${clientName}`;
    case 'Microsoft Teams':
      return `Se intentó contactar a ${clientName} por Microsoft Teams`;
    case 'Visita':
      return `Se visitó a ${clientName}`;
    default:
      return `Se intentó contactar a ${clientName} por ${channelLabel(channel)}`;
  }
}

function rescheduleEnding(date?: string): string {
  return `Se reprogramará${formatDate(date) ? ` para el ${formatDate(date)}` : ' en la fecha seleccionada'}.`;
}

export function buildManagementObservation(input: ManagementObservationInput): string {
  const clientName = input.clientName.trim() || 'el cliente';
  const code = input.tipificationCode;
  const outcome = telegestionOutcome(code, 'S');
  const promiseDate = formatDate(input.promiseDate);
  const paymentDate = formatDate(input.paymentDate);

  if (outcome === 'promise') {
    const contactName = input.contactName?.trim() || clientName;
    return `Se contactó con ${contactName} por ${channelLabel(input.channel)}. Acordó pagar ${input.currency}${input.promiseAmount || '[monto]'} el ${promiseDate || '[fecha]'}.`;
  }

  if (outcome === 'payment') {
    const payer = input.paymentMadeBy?.trim() || '[persona que realizó el pago]';
    return `Se registró un pago de ${input.currency}${input.paymentAmount || '[monto]'} realizado por ${payer} el ${paymentDate || '[fecha]'}.`;
  }

  if (hasNoCustomerContact(code)) {
    if (OUTBOUND_MESSAGE_CODES.has(code)) {
      const label = getTelegestionTipificationLabel(code);
      return `Se registró “${label}” para ${clientName}. ${rescheduleEnding(input.rescheduleDate)}`;
    }
    const detail = code === '102'
      ? 'se dejó el mensaje con un tercero'
      : code === '103'
        ? 'no fue posible localizarlo'
        : 'no hubo respuesta del cliente';
    return `${noContactAction(input.channel, clientName)}; ${detail}. ${rescheduleEnding(input.rescheduleDate)}`;
  }

  const label = getTelegestionTipificationLabel(code);
  if (code === '204') {
    return `Se contactó con ${clientName} por ${channelLabel(input.channel)} sin lograr una promesa de pago. ${rescheduleEnding(input.rescheduleDate)}`;
  }

  return `Se registró “${label || 'gestión'}” para ${clientName} por ${channelLabel(input.channel)}. ${rescheduleEnding(input.rescheduleDate)}`;
}
