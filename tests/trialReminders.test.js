const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dueMilestone, runTrialReminders } = require('../utils/trialReminderService');
const DAY = 86400000;
const start = new Date('2026-01-01T00:00:00Z');
const sub = { _id: 'test', shipperId: 'shipper', stripeCustomerId: 'cus',
  stripeSubscriptionId: 'sub', status: 'trialing', trialStart: start,
  trialEnd: new Date(+start + 30 * DAY) };
test('milestones, short trials, cancellation and expiration', () => {
  for (const [day, expected] of [[14, null], [15, 15], [24, 15], [25, 25], [29, 25], [30, null]]) {
    assert.equal(dueMilestone(sub, new Date(+start + day * DAY)), expected);
  }
  assert.equal(dueMilestone({ ...sub, cancelAtPeriodEnd: true }, new Date(+start + 16 * DAY)), null);
  assert.equal(dueMilestone({ ...sub, status: 'active' }, new Date(+start + 16 * DAY)), null);
  assert.equal(dueMilestone({ ...sub, trialEnd: new Date(+start + DAY) }, new Date(+start + 16 * DAY)), null);
});
function harness({ canceled = false, fail = false } = {}) {
  const state = { sent: false, locked: false, emails: [] };
  const subscriptions = {
    find: () => ({ cursor: async function* () { yield sub; } }),
    findOneAndUpdate: async () => {
      if (state.sent || state.locked) return null;
      state.locked = true; return sub;
    },
    updateOne: async (_, update) => {
      if (update.$set) state.sent = true;
      if (update.$unset) state.locked = false;
    },
  };
  const stripe = { subscriptions: { retrieve: async () => ({ id: 'sub',
    status: 'trialing', cancel_at_period_end: canceled,
    trial_end: +sub.trialEnd / 1000,
    items: { data: [{ price: { unit_amount: 9900, currency: 'usd', recurring: { interval: 'month' } } }] } }) },
    invoices: { createPreview: async () => ({ amount_due: 8900, currency: 'usd' }) } };
  const sendEmail = async args => { if (fail) throw new Error('SMTP unavailable'); state.emails.push(args); };
  return { state, subscriptions, stripe, sendEmail, now: new Date(+start + 25 * DAY) };
}
test('uses actual invoice amount and date; prevents repeat and concurrent sends', async () => {
  const h = harness();
  await Promise.all([runTrialReminders(h), runTrialReminders(h)]);
  await runTrialReminders(h);
  assert.equal(h.state.emails.length, 1);
  assert.equal(h.state.emails[0].amount, 8900);
  assert.equal(h.state.emails[0].daysLeft, 5);
  assert.deepEqual(h.state.emails[0].billingDate, sub.trialEnd);
});
test('skips live Stripe cancellation even with stale database status', async () => {
  const h = harness({ canceled: true }); await runTrialReminders(h);
  assert.equal(h.state.emails.length, 0); assert.equal(h.state.locked, false);
});
test('failed delivery releases claim for retry', async () => {
  const h = harness({ fail: true }); await runTrialReminders(h);
  assert.equal(h.state.sent, false); assert.equal(h.state.locked, false);
  h.sendEmail = async args => h.state.emails.push(args);
  await runTrialReminders(h); assert.equal(h.state.emails.length, 1);
});

test('trial cancellation schedules Stripe cancellation and returns trial access end', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../controllers/shipper/shipperStripeController'), 'utf8');
  const code = source.slice(source.indexOf('exports.cancelSubscription ='), source.indexOf('// GET PLAN DETAILS'));
  let update, saved = false, response;
  const record = { ...sub, save: async () => { saved = true; } };
  const context = { exports: {}, console, Date,
    Shipper: { findById: async () => ({ _id: 'shipper' }) },
    subscriptionModel: { findOne: async () => record },
    stripe: { subscriptions: {
      retrieve: async () => ({ status: 'trialing' }),
      update: async (id, args) => { update = { id, args }; return { status: 'trialing' }; },
    } },
    apiResponse: {}, getStoredSubscriptionPlanType: () => 'monthly',
  };
  vm.runInNewContext(code, context);
  await context.exports.cancelSubscription({ body: {}, user: { id: 'shipper' } }, {
    json: value => { response = value; },
    status: code => { throw new Error(`Unexpected response ${code}`); },
  });
  assert.equal(update.id, 'sub');
  assert.equal(update.args.cancel_at_period_end, true);
  assert.equal(saved, true);
  assert.equal(record.cancelAtPeriodEnd, true);
  assert.equal(response.success, true);
  assert.equal(response.data.accessValidTill, sub.trialEnd);
});

test('email includes remaining days, renewal fee/date and cancellation instructions', async () => {
  const mailer = require('nodemailer');
  const Shipper = require('../models/shipper/shipperModel');
  const originalTransport = mailer.createTransport;
  const originalFind = Shipper.findById;
  let message;
  try {
    Shipper.findById = async () => ({ email: 'trial@example.com' });
    mailer.createTransport = () => ({ sendMail: async value => { message = value; } });
    await require('../utils/subscriptionEmailService').sendTrialReminderEmail({
      shipperId: 'shipper', daysLeft: 5, amount: 8900, currency: 'usd',
      billingDate: new Date('2026-01-31T00:00:00Z'), interval: 'month',
    });
    for (const expected of ['5 days left', '$89.00', 'January 31, 2026',
      'automatically charged', 'Settings', 'Subscription', 'Cancel Plan']) {
      assert.ok(message.text.includes(expected), expected);
    }
    assert.ok(message.html.includes('Cancel Plan'));
    assert.ok(message.html.includes('/shipper/settings?tab=billing'));
    assert.ok(message.html.includes('First payment'));
    assert.ok(message.html.includes('Charge date (UTC)'));
  } finally {
    Shipper.findById = originalFind;
    mailer.createTransport = originalTransport;
  }
});


test('missing or invalid reminder data is rejected before email delivery', async () => {
  const { sendTrialReminderEmail } = require('../utils/subscriptionEmailService');
  const valid = { shipperId: 'shipper', daysLeft: 5, amount: 8900,
    currency: 'usd', billingDate: new Date('2026-01-31T00:00:00Z') };
  for (const invalid of [{ amount: undefined }, { amount: -1 }, { daysLeft: 0 },
    { billingDate: new Date('invalid') }, { currency: '' }]) {
    await assert.rejects(sendTrialReminderEmail({ ...valid, ...invalid }),
      /Invalid trial reminder billing data/);
  }
});
