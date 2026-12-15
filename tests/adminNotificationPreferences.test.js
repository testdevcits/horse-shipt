const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const policy = require('../utils/adminNotificationPolicy');
const { buildNotificationFilter } = require('../utils/adminNotificationFilters');
const prefs = () => policy.normalizePreferences();
test('notification categories distinguish signups, delivery, payments and support', () => {
  for (const [event, type, data, expected] of [
    ['new_user_signup', 'user', { role: 'customer' }, 'customerSignups'],
    ['new_user_signup', 'user', { role: 'shipper' }, 'shipperSignups'],
    ['horse_shipt:shipment_delivered', 'delivery_completed', {}, 'deliveries'],
    ['horse_shipt:payment_received', 'payment_received', {}, 'payments'],
    ['support_ticket_created', 'support', {}, 'support'],
    ['horse_shipt:quote_created', 'quote_created', {}, 'quotes'],
    ['chat_message_created', 'message', {}, 'messages'],
    ['newsletter_verified', 'newsletter', {}, 'newsletter'],
    ['unrecognized_event', 'notification', {}, 'other'],
  ]) assert.equal(policy.notificationCategory({ event, type, data }), expected);
});
test('per-admin opt outs and category choices independently control email recipients', () => {
  const a = prefs(); a.categories.customerSignups = false;
  const b = prefs(); b.enabled = false;
  const admins = [{ email: 'a@example.com', notificationEmailPreferences: a },
    { email: 'b@example.com', notificationEmailPreferences: b }, { email: 'c@example.com' }];
  assert.deepEqual(policy.recipientsFor({}, admins, { event: 'new_user_signup', data: { role: 'customer' } }), ['c@example.com']);
  assert.deepEqual(policy.recipientsFor({}, admins, { event: 'shipment_delivered' }), ['a@example.com', 'c@example.com']);
  assert.deepEqual(policy.recipientsFor({ email: false }, admins, {}), []);
});
test('shared inbox respects category choices without bypassing personal opt outs', () => {
  const off = prefs(); off.enabled = false;
  const admin = { email: 'admin@example.com', notificationEmailPreferences: off };
  assert.deepEqual(policy.recipientsFor({ emailRecipient: 'ADMIN@example.com' }, [admin], {}), []);
  const shared = prefs(); shared.categories.deliveries = false;
  assert.deepEqual(policy.recipientsFor({ emailRecipient: 'shared@example.com', sharedEmailPreferences: shared }, [admin], { event: 'shipment_delivered' }), []);
  assert.deepEqual(policy.recipientsFor({ emailRecipient: 'shared@example.com' }, [{ email: 'legacy@example.com' }], {}), ['shared@example.com']);
  const customized = { email: 'chosen@example.com', notificationEmailPreferences: { ...prefs(), customized: true } };
  assert.deepEqual(policy.recipientsFor({ emailRecipient: 'shared@example.com' }, [customized], {}), ['chosen@example.com', 'shared@example.com']);
});
test('preferences require complete boolean choices and reject unknown categories', () => {
  assert.deepEqual(policy.validatePreferences(prefs()), prefs());
  for (const input of [null, { enabled: 'false', categories: {} }, { ...prefs(), categories: { ...prefs().categories, invalid: true } }]) assert.throws(() => policy.validatePreferences(input), { status: 400 });
});
test('filters combine customer IDs, event, type, status, literal search and inclusive UTC dates', () => {
  const id = '507f1f77bcf86cd799439011';
  const filter = buildNotificationFilter({ customer: 'buyer', event: 'new_user_signup', type: 'user', status: 'unread', search: '.*', from: '2026-12-01', to: '2026-12-04' }, [id]);
  assert.equal(filter.event, 'new_user_signup'); assert.equal(filter.type, 'user'); assert.equal(filter.read, false);
  assert.equal(filter.createdAt.$gte.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(filter.createdAt.$lt.toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(filter.$and[0].$or[0].title.source, '\\.\\*');
  assert.equal(filter.$and[1].$or[1]['data.customerId'].$in[0], id);
  assert.equal(String(filter.$and[1].$or[1]['data.customerId'].$in[1]), id);
  assert.throws(() => buildNotificationFilter({ from: '2026-02-30' }), { status: 400 });
  assert.throws(() => buildNotificationFilter({ from: '2026-12-05', to: '2026-12-01' }), { status: 400 });
});
function loadSender() {
  const messages = [], inApp = [];
  const preferences = prefs(); preferences.categories.customerSignups = false;
  const admins = [{ _id: 'a', role: 'admin', email: 'admin@example.com', notificationEmailPreferences: preferences }];
  const deps = {
    '../models/admin/Admin': { find: () => ({ select: () => ({ lean: async () => admins }) }) },
    '../models/admin/AdminSettings': { findOne: async () => ({ notifications: { inApp: true, email: true } }) },
    '../models/common/UserNotification': { insertMany: async records => { inApp.push(...records); return records; } },
    './transporter': { sendMail: async message => messages.push(message) },
    './mailTemplates/baseTemplate': require('../utils/mailTemplates/baseTemplate'),
    '../sockets/realtimeSocket': { ADMIN_ROOM: 'admin' },
    './adminNotificationPolicy': policy,
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/adminNotifications'), 'utf8'), {
    require: key => deps[key], module, exports: module.exports, process: { env: {} }, console,
  });
  return { sender: module.exports, messages, inApp };
}
test('signup preference suppresses email while retaining in-app notification', async () => {
  const h = loadSender();
  await h.sender.sendNewUserSignupAdminNotification({ user: { _id: 'customer', role: 'customer', name: 'Buyer', email: 'buyer@example.com' } });
  assert.equal(h.messages.length, 0); assert.equal(h.inApp.length, 1);
  assert.equal(h.inApp[0].event, 'new_user_signup');
});
test('generic delivery notifications use the same preference-controlled sender', async () => {
  const h = loadSender();
  await h.sender.sendAdminNotification({ message: 'Delivery completed', event: 'horse_shipt:shipment_delivered', type: 'delivery_completed' });
  assert.equal(h.messages.length, 1); assert.equal(h.inApp.length, 1);
  assert.equal(h.messages[0].to, 'admin@example.com');
});
test('personal preference update targets authenticated admin, ignoring body IDs', async () => {
  const source = fs.readFileSync(require.resolve('../controllers/admin/adminNotification.controller'), 'utf8');
  const code = source.slice(source.indexOf('exports.updateMyEmailPreferences ='));
  let updatedId, saved;
  const context = { exports: {}, validatePreferences: policy.validatePreferences, normalizePreferences: policy.normalizePreferences,
    HorseAdmin: { findByIdAndUpdate: async (id, update) => { updatedId = id; saved = update.$set.notificationEmailPreferences; return { notificationEmailPreferences: saved }; } } };
  vm.runInNewContext(code, context);
  const res = { json: value => value, status() { return this; } };
  await context.exports.updateMyEmailPreferences({ admin: { id: 'own-admin' }, body: { ...prefs(), adminId: 'another-admin' } }, res);
  assert.equal(updatedId, 'own-admin'); assert.equal(saved.customized, true);
});

test('completed delivery emits admin notification once and repeat verification is rejected', async () => {
  const source = fs.readFileSync(require.resolve('../controllers/shipper/deliveryController'), 'utf8');
  const code = source.slice(source.indexOf('exports.verifyDeliveryOtp ='), source.indexOf('exports.getShipmentDeliveryStatus'));
  const sent = [];
  const shipment = { _id: 'shipment', shipmentCode: 'HS-TEST', shipper: 'shipper', customer: 'customer',
    deliveryOtp: '123456', deliveryOtpExpires: new Date(Date.now() + 60000), save: async () => {} };
  const quote = { _id: 'quote', paymentStatus: 'paid', shipper: {}, save: async () => {} };
  const context = { exports: {}, Date, console: { error: () => {} }, apiResponse: {},
    CustomerShipment: { findById: async () => shipment },
    ShipmentQuote: { findOne: () => ({ populate: async () => quote }) },
    stripe: { paymentIntents: { retrieve: async () => { throw new Error('Payout handled separately'); } } },
    ensureDeliveryInvoices: async () => {},
    sendAdminNotification: async value => sent.push(value),
  };
  vm.runInNewContext(code, context);
  let status = 200;
  const res = { json: value => value, status(value) { status = value; return this; } };
  const req = { params: { shipmentId: 'shipment' }, body: { otp: '123456' }, user: { id: 'shipper' } };
  await context.exports.verifyDeliveryOtp(req, res);
  assert.equal(status, 200); assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'horse_shipt:shipment_delivered');
  assert.equal(sent[0].data.customerId, 'customer');
  await context.exports.verifyDeliveryOtp(req, res);
  assert.equal(status, 400); assert.equal(sent.length, 1);
});

test('notification controller applies filters, returns facets and does not mark rows read', async () => {
  const source = fs.readFileSync(require.resolve('../controllers/admin/adminNotification.controller'), 'utf8');
  const code = source.slice(source.indexOf('exports.getNotifications ='), source.indexOf('const normalizeIds'));
  let queried;
  const context = { exports: {}, console,
    getAdminSettings: async () => ({ notifications: { inApp: true } }),
    normalizeSearch: require("../utils/searchValidation").normalizeSearch,
    buildNotificationFilter, literal: require('../utils/adminNotificationFilters').literal,
    mongoose: require('mongoose'),
    Customer: { find: () => ({ select: () => ({ limit: () => ({ lean: async () => [{ _id: '507f1f77bcf86cd799439011' }] }) }) }) },
    UserNotification: {
      find: query => { queried = query; return { sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }) }; },
      countDocuments: async () => 0,
      distinct: async key => key === 'event' ? ['new_user_signup'] : ['user'],
    },
  };
  vm.runInNewContext(code, context);
  let body;
  const res = { json: value => { body = value; }, status() { return this; } };
  await context.exports.getNotifications({ query: { customer: 'Buyer', event: 'new_user_signup', from: '2026-12-01' } }, res);
  assert.equal(body.success, true); assert.equal(queried.event, 'new_user_signup');
  assert.ok(queried.$and); assert.equal(body.filters.events[0], 'new_user_signup');
});
