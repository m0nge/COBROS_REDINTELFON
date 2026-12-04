import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildManagementObservation,
  hasNoCustomerContact,
} from '../src/utils/managementObservations.ts';

test('generates an editable no-contact note from the selected channel and reschedule date', () => {
  assert.equal(
    buildManagementObservation({
      clientName: 'María López',
      channel: 'Llamada',
      tipificationCode: '100',
      currency: '$',
      rescheduleDate: '2026-12-09',
    }),
    'Se llamó a María López; no hubo respuesta del cliente. Se reprogramará para el 09/12/2026.',
  );
});

test('uses channel-appropriate wording for a no-contact email and third-party message', () => {
  assert.equal(
    buildManagementObservation({
      clientName: 'Comercial Uno',
      channel: 'Email',
      tipificationCode: '103',
      currency: '$',
    }),
    'Se envió un correo a Comercial Uno; no fue posible localizarlo. Se reprogramará en la fecha seleccionada.',
  );
  assert.match(
    buildManagementObservation({
      clientName: 'Comercial Uno',
      channel: 'WhatsApp',
      tipificationCode: '102',
      currency: '$',
    }),
    /Se envió un mensaje por WhatsApp a Comercial Uno; se dejó el mensaje con un tercero/,
  );
});

test('includes the entered promise amount, date, contact, and channel in the note', () => {
  assert.equal(
    buildManagementObservation({
      clientName: 'Cliente Demo',
      contactName: 'Ana García',
      channel: 'WhatsApp',
      tipificationCode: '200',
      currency: '$',
      promiseAmount: '125.50',
      promiseDate: '2026-12-12',
    }),
    'Se contactó con Ana García por WhatsApp. Acordó pagar $125.50 el 12/12/2026.',
  );
});

test('includes payment details and identifies no-customer-contact tipifications', () => {
  assert.equal(
    buildManagementObservation({
      clientName: 'Cliente Demo',
      channel: 'Llamada',
      tipificationCode: '413',
      currency: 'Q',
      paymentAmount: '250',
      paymentDate: '2026-12-04',
      paymentMadeBy: 'Luis Pérez',
    }),
    'Se registró un pago de Q250 realizado por Luis Pérez el 04/12/2026.',
  );
  assert.equal(hasNoCustomerContact('100'), true);
  assert.equal(hasNoCustomerContact('102'), true);
  assert.equal(hasNoCustomerContact('103'), true);
  assert.equal(hasNoCustomerContact('104'), true);
  assert.equal(hasNoCustomerContact('200'), false);
  assert.match(
    buildManagementObservation({
      clientName: 'Cliente Demo',
      channel: 'Llamada',
      tipificationCode: '104',
      currency: '$',
    }),
    /Se registró “SMS AVISO” para Cliente Demo/,
  );
});
