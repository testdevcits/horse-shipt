const Subscription = require('../models/shipper/subscriptionModel');
const { sendTrialReminderEmail } = require('./subscriptionEmailService');
const DAY = 24 * 60 * 60 * 1000;

// Use the latest due milestone after downtime, rather than sending two emails together.
function dueMilestone(subscription, now = new Date()) {
  if (subscription.status !== 'trialing' || subscription.cancelAtPeriodEnd ||
      !subscription.trialStart || !subscription.trialEnd ||
      new Date(subscription.trialEnd) <= now) return null;
  const elapsed = (now - new Date(subscription.trialStart)) / DAY;
  return elapsed >= 25 ? 25 : elapsed >= 15 ? 15 : null;
}

async function runTrialReminders({ now = new Date(), stripe = require('../config/stripe'),
  subscriptions = Subscription, sendEmail = sendTrialReminderEmail } = {}) {
  const candidates = subscriptions.find({
    status: 'trialing', cancelAtPeriodEnd: { $ne: true },
    trialStart: { $lte: new Date(now - 15 * DAY) }, trialEnd: { $gt: now },
  }).cursor();
  for await (const subscription of candidates) {
    const day = dueMilestone(subscription, now);
    if (!day) continue;
    const key = `trialReminders.day${day}`;
    const lockedUntil = new Date(now.getTime() + 15 * 60 * 1000);
    const filter = { _id: subscription._id, status: 'trialing',
      cancelAtPeriodEnd: { $ne: true }, [`${key}.sentAt`]: null,
      $or: [{ [`${key}.lockedUntil`]: null },
        { [`${key}.lockedUntil`]: { $lte: now } }] };
    const claimed = await subscriptions.findOneAndUpdate(filter,
      { $set: { [`${key}.lockedUntil`]: lockedUntil } }, { new: true });
    if (!claimed) continue;
    const owned = { _id: subscription._id, [`${key}.lockedUntil`]: lockedUntil };
    try {
      // Recheck Stripe so canceled subscriptions with delayed webhooks are skipped.
      const live = await stripe.subscriptions.retrieve(subscription.stripeSubscriptionId);
      if (live.status !== 'trialing' || live.cancel_at_period_end || live.cancel_at ||
          !live.trial_end || live.trial_end * 1000 <= now.getTime()) continue;
      const price = live.items?.data?.[0]?.price;
      // Do not guess the charge for tiered/metered or multi-item plans.
      if (live.items.data.length !== 1 || !Number.isFinite(price?.unit_amount) ||
          !price.currency || price.recurring?.usage_type === 'metered') {
        throw new Error('Cannot determine trial renewal amount');
      }
      const invoice = await stripe.invoices.createPreview({
        customer: subscription.stripeCustomerId, subscription: live.id,
      });
      if (!Number.isFinite(invoice.amount_due) || !invoice.currency) {
        throw new Error('Missing renewal invoice amount');
      }
      await sendEmail({ shipperId: subscription.shipperId,
        daysLeft: Math.ceil((live.trial_end * 1000 - now.getTime()) / DAY),
        amount: invoice.amount_due, currency: invoice.currency,
        billingDate: new Date(live.trial_end * 1000),
        interval: price.recurring?.interval || 'month' });
      await subscriptions.updateOne(owned, { $set: { [`${key}.sentAt`]: new Date() } });
    } catch (error) {
      console.error(`Trial reminder ${subscription._id} day ${day}:`, error.message);
    } finally {
      await subscriptions.updateOne(owned, { $unset: { [`${key}.lockedUntil`]: '' } });
    }
  }
}

function scheduleTrialReminders() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await runTrialReminders(); }
    catch (error) { console.error('Trial reminders:', error.message); }
    finally { running = false; }
  };
  run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return timer;
}
module.exports = { dueMilestone, runTrialReminders, scheduleTrialReminders };
