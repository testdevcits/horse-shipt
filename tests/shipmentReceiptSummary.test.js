const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildShipmentReceiptSummary } = require('../utils/shipmentReceiptSummary');
const quote = { shipper: { name: 'Reliable Horse Transport' }, shipment: {
  shipmentCode: 'HS-123', horses: [{ registeredName: 'Midnight' }, { barnName: 'Star' }],
  pickupDateRange: { start: '2026-12-10T00:00:00Z', end: '2026-12-11T00:00:00Z' },
  deliveryDateRange: { start: '2026-12-12T00:00:00Z', end: '2026-12-12T00:00:00Z' },
} };
test('receipt identifies the shipment, all horses, date ranges and shipper', () => {
  const summary = buildShipmentReceiptSummary(quote);
  for (const text of ['HS-123', 'Midnight, Star',
    'Pickup dates: Dec 10, 2026 - Dec 11, 2026', 'Delivery dates: Dec 12, 2026',
    'Reliable Horse Transport', 'https://horseshipt.com', 'track your shipment']) {
    assert.ok(summary.includes(text), text);
  }
});
test('missing and invalid dates never become Invalid Date or invented dates', () => {
  const summary = buildShipmentReceiptSummary({ shipment: { pickupDateRange: { start: 'bad' } } });
  assert.ok(summary.includes('Pickup dates: To be confirmed'));
  assert.ok(summary.includes('Shipper: See shipment details'));
  assert.ok(!summary.includes('undefined'));
  assert.ok(!summary.includes('Invalid Date'));
});
test('large horse lists stay within Stripe limit and keep dates and login instruction', () => {
  const summary = buildShipmentReceiptSummary({ ...quote, shipment: { ...quote.shipment,
    horses: Array.from({ length: 100 }, () => ({ registeredName: 'A'.repeat(200) })),
  } });
  assert.ok(summary.length <= 1000);
  assert.ok(summary.includes('see shipment for full horse details'));
  assert.ok(summary.includes('Delivery dates:'));
  assert.ok(summary.includes('https://horseshipt.com'));
});

test('payment creation passes the summary to Stripe without changing amount or recipient', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../controllers/customer/customerQuoteController'), 'utf8');
  const code = source.slice(source.indexOf('exports.createPaymentIntent ='), source.indexOf('exports.cancelQuote ='));
  let payment, status;
  const record = { ...quote, _id: 'quote-1', totalPrice: 1250, currency: 'usd',
    status: 'pending', shipment: { ...quote.shipment, _id: 'shipment-1', customer: 'customer-1' },
    shipper: { ...quote.shipper, _id: 'shipper-1' }, save: async () => {} };
  const context = { exports: {}, console, buildShipmentReceiptSummary, apiResponse: {},
    ShipmentQuote: { findById: () => ({ populate: () => ({ populate: async () => record }) }) },
    stripe: { paymentIntents: { create: async args => {
      payment = args; return { id: 'pi_test', client_secret: 'test_secret' };
    } } },
  };
  vm.runInNewContext(code, context);
  const res = { status: value => { status = value; return res; }, json: value => value };
  await context.exports.createPaymentIntent({ params: { quoteId: 'quote-1' },
    user: { _id: 'customer-1', email: 'buyer@example.com' } }, res);
  assert.equal(status, 200);
  assert.equal(payment.amount, 125000);
  assert.equal(payment.receipt_email, 'buyer@example.com');
  assert.equal(payment.description, buildShipmentReceiptSummary(record));
  assert.ok(payment.description.includes('Midnight'));
});
