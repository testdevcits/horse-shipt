const { apiResponse } = require("../../responses/api.response");
// ==========================================================
// IMPORTS
// ==========================================================
const Stripe = require("stripe");
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const Shipper = require("../../models/shipper/shipperModel");
const ShipmentQuote = require("../../models/shipper/ShipmentQuote");
const subscriptionModel = require("../../models/shipper/subscriptionModel");

const {
  sendSubscriptionEmail,
} = require("../../utils/subscriptionEmailService");
const { sendAdminNotification } = require("../../utils/adminNotifications");
const { buildFrontendUrl } = require("../../utils/frontendUrl");
const { buildShipmentReceiptSummary } = require("../../utils/shipmentReceiptSummary");
const { baseTemplate, escapeHtml } = require("../../utils/mailTemplates/baseTemplate");
const { enqueueEmail } = require("../../jobs/emailJobs");
const { queueEnabled } = require("../../jobs/config");
const nodemailer = require("nodemailer");

const LIVE_SUBSCRIPTION_STATUSES = [
  "active",
  "trialing",
  "past_due",
  "incomplete",
  "unpaid",
  "paused",
];

const getInvoiceSubscriptionId = (invoice) =>
  invoice
    ? invoice.subscription ||
      invoice.subscription_details?.subscription ||
      invoice.lines?.data?.[0]?.subscription ||
      null
    : null;

const normalizeStripeId = (value) => {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value.id || null;
};

const getSubscriptionPlanConfig = (planType = "daily") => {
  const normalizedPlanType =
    String(planType || "daily").toLowerCase() === "monthly"
      ? "monthly"
      : "daily";

  const priceId =
    normalizedPlanType === "monthly"
      ? process.env.STRIPE_MONTHLY_PRICE_ID
      : process.env.STRIPE_DAILY_PRICE_ID;

  return {
    planType: normalizedPlanType,
    priceId,
    planName:
      normalizedPlanType === "monthly"
        ? "Test Monthly Subscription"
        : "Test Daily Subscription",
  };
};

const normalizePlanType = (planType = "daily") => {
  const value = String(planType || "daily").toLowerCase();
  if (["year", "yearly", "annual"].includes(value)) return "yearly";
  if (["month", "monthly"].includes(value)) return "monthly";
  return "daily";
};

const getTrialDaysForPlan = (planType = "daily") => {
  const normalizedPlanType = normalizePlanType(planType);
  const envKey =
    normalizedPlanType === "yearly"
      ? "STRIPE_YEARLY_TRIAL_DAYS"
      : `STRIPE_${normalizedPlanType.toUpperCase()}_TRIAL_DAYS`;
  const configuredDays = Number(process.env[envKey]);

  if (Number.isInteger(configuredDays) && configuredDays >= 0) {
    return configuredDays;
  }

  return normalizedPlanType === "daily" ? 1 : 30;
};

const getPlanTypeFromPrice = (price = {}) => {
  const interval = price.recurring?.interval;
  const intervalCount = price.recurring?.interval_count || 1;

  if (interval === "year" && intervalCount === 1) return "yearly";
  if (interval === "month" && intervalCount === 1) return "monthly";
  if (interval === "day" && intervalCount === 1) return "daily";

  return null;
};

const getPlanTypeFromSubscriptionPrice = (price = {}) =>
  getPlanTypeFromPrice(price) ||
  (price.recurring?.interval ? normalizePlanType(price.recurring.interval) : null);

const getStoredSubscriptionPlanType = (subscription = {}) =>
  subscription.planType ||
  (subscription.interval ? normalizePlanType(subscription.interval) : "subscription");

const syncTrialEndForPlan = async (subscription, planType) => {
  const trialDays = getTrialDaysForPlan(planType);
  const nowTs = Math.floor(Date.now() / 1000);

  if (
    !subscription?.id ||
    subscription.status !== "trialing" ||
    !subscription.trial_start ||
    !subscription.trial_end ||
    trialDays <= 0
  ) {
    return subscription;
  }

  const expectedTrialEnd = subscription.trial_start + trialDays * 24 * 60 * 60;

  if (
    expectedTrialEnd > nowTs + 60 &&
    subscription.trial_end > expectedTrialEnd + 60
  ) {
    return stripe.subscriptions.update(subscription.id, {
      trial_end: expectedTrialEnd,
      proration_behavior: "none",
      metadata: {
        ...(subscription.metadata || {}),
        trialDays: String(trialDays),
        plan: normalizePlanType(planType),
      },
      expand: ["items.data.price"],
    });
  }

  return subscription;
};

const buildPlanFromPrice = (price, planType = getPlanTypeFromPrice(price)) => ({
  priceId: price.id,
  amount: price.unit_amount / 100,
  currency: price.currency,
  interval: price.recurring?.interval || "month",
  intervalCount: price.recurring?.interval_count || 1,
  productName: price.product?.name || "Subscription",
  label:
    planType === "yearly"
      ? "Yearly Plan"
      : planType === "monthly"
      ? "Monthly Plan"
      : "Daily Plan",
  planType,
  created: price.created,
});

let activePlansCache = null;
let activePlansCacheAt = 0;
const ACTIVE_PLANS_CACHE_MS = 60 * 1000;

const getActiveSubscriptionPlansFromStripe = async () => {
  if (activePlansCache && Date.now() - activePlansCacheAt < ACTIVE_PLANS_CACHE_MS) {
    return activePlansCache;
  }
  const subscriptionProductId = process.env.STRIPE_SUBSCRIPTION_PRODUCT_ID;
  const prices = await stripe.prices.list({
    active: true,
    type: "recurring",
    limit: 100,
    expand: ["data.product"],
  });

  const plans = {};
  const allPlans = prices.data
    .filter((price) => {
      const product = price.product;
      if (!product || product.active === false || !getPlanTypeFromPrice(price)) {
        return false;
      }

      if (subscriptionProductId) {
        return product.id === subscriptionProductId;
      }

      return true;
    })
    .map((price) => buildPlanFromPrice(price))
    .sort((a, b) => b.created - a.created);

  allPlans.forEach((plan) => {
    if (!plans[plan.planType]) plans[plan.planType] = plan;
  });

  const envPriceIds = {
    daily: process.env.STRIPE_DAILY_PRICE_ID,
    monthly: process.env.STRIPE_MONTHLY_PRICE_ID,
    yearly:
      process.env.STRIPE_YEARLY_PRICE_ID || process.env.STRIPE_ANNUAL_PRICE_ID,
  };

  await Promise.all(
    Object.entries(envPriceIds).map(async ([planType, priceId]) => {
      if (!priceId) return;
      try {
        const price = await stripe.prices.retrieve(priceId, {
          expand: ["product"],
        });
        if (price.active && price.type === "recurring") {
          plans[planType] = buildPlanFromPrice(price, planType);
        }
      } catch (error) {
        // Ignore stale env price IDs; active Stripe prices still drive plans.
      }
    })
  );

  const result = {
    daily: plans.daily || null,
    monthly: plans.monthly || null,
    yearly: plans.yearly || null,
    plans: ["daily", "monthly", "yearly"]
      .map((key) => plans[key])
      .filter(Boolean),
  };
  activePlansCache = result;
  activePlansCacheAt = Date.now();
  return result;
};

const getSelectedSubscriptionPlan = async ({ planType = "daily", priceId }) => {
  if (priceId) {
    const price = await stripe.prices.retrieve(priceId, { expand: ["product"] });
    const resolvedPlanType = getPlanTypeFromPrice(price);

    if (!price.active || price.type !== "recurring" || !resolvedPlanType) {
      return null;
    }

    return buildPlanFromPrice(price, resolvedPlanType);
  }

  const activePlans = await getActiveSubscriptionPlansFromStripe();
  const normalizedPlanType = normalizePlanType(planType);

  if (activePlans[normalizedPlanType]) {
    return activePlans[normalizedPlanType];
  }

  const legacyPlan = getSubscriptionPlanConfig(
    normalizedPlanType === "monthly" ? "monthly" : "daily"
  );

  if (!legacyPlan.priceId) return null;

  const price = await stripe.prices.retrieve(legacyPlan.priceId, {
    expand: ["product"],
  });

  return buildPlanFromPrice(price, normalizedPlanType);
};

// ==========================================================
// GET PLATFORM COUNTRY
// ==========================================================
const getPlatformCountry = async () => {
  try {
    const account = await stripe.accounts.retrieve();
    return account.country || "US";
  } catch (err) {
    
    return "US";
  }
};

// ==========================================================
// CREATE STRIPE CONNECT ACCOUNT (EXPRESS)
// ==========================================================
exports.createStripeAccount = async (req, res) => {
  
  try {
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper) {
      
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    // Already exists
    if (shipper.stripeAccountId) {
      
      return res.status(200).json({
        success: true,
        message: apiResponse.STRIPE_ACCOUNT_ALREADY_EXISTS,
        stripeAccountId: shipper.stripeAccountId,
      });
    }

    // Get platform country
    const platformCountry = await getPlatformCountry();

    // Allowed countries
    const allowedCountries = ["US", "IN"];

    const accountCountry = allowedCountries.includes(platformCountry)
      ? platformCountry
      : "US";

    // Create express account
    const account = await stripe.accounts.create({
      type: "express",
      country: accountCountry,
      email: shipper.email,

      business_type: "individual",

      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },

      metadata: {
        shipperId: shipper._id.toString(),
      },
    });

    // Save account ID
    shipper.stripeAccountId = account.id;
    shipper.stripeVerified = false;

    await shipper.save();

    

    res.status(200).json({
      success: true,
      message: apiResponse.STRIPE_ACCOUNT_CREATED_SUCCESSFULLY,
      stripeAccountId: account.id,
      accountCountry,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: error.message,
      error: error.message,
    });
  }
};

// ==========================================================
// CREATE STRIPE ONBOARDING LINK
// ==========================================================
exports.createOnboardingLink = async (req, res) => {
  
  try {
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper || !shipper.stripeAccountId) {
      
      return res.status(400).json({
        success: false,
        message: apiResponse.STRIPE_ACCOUNT_NOT_CREATED,
      });
    }

    const refreshUrl = buildFrontendUrl("/shipper/dashboard?stripe=refresh");
    const returnUrl = buildFrontendUrl("/shipper/dashboard?stripe=success");

    

    const accountLink = await stripe.accountLinks.create({
      account: shipper.stripeAccountId,

      refresh_url: refreshUrl,

      return_url: returnUrl,

      type: "account_onboarding",

      collect: "eventually_due",
    });

    

    res.json({
      success: true,
      onboardingUrl: accountLink.url,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: error.message,
      error: error.message,
    });
  }
};

// ==========================================================
// CHECK STRIPE ACCOUNT STATUS
// ==========================================================
exports.checkStripeStatus = async (req, res) => {
  
  try {
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper || !shipper.stripeAccountId) {
      
      return res.status(400).json({
        success: false,
        message: apiResponse.STRIPE_ACCOUNT_NOT_CREATED,
      });
    }

    const account = await stripe.accounts.retrieve(shipper.stripeAccountId);

    shipper.stripeChargesEnabled = account.charges_enabled;
    shipper.stripePayoutsEnabled = account.payouts_enabled;
    shipper.stripeOnboardingCompleted = account.details_submitted;

    shipper.stripeVerified =
      account.details_submitted &&
      account.charges_enabled &&
      account.payouts_enabled;

    await shipper.save();

    

    res.json({
      success: true,
      verified: shipper.stripeVerified,
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
      onboardingCompleted: account.details_submitted,
      needsVerification: account.requirements?.currently_due?.length > 0,
      requirements: account.requirements,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// ==========================================================
// STRIPE WEBHOOK
// ==========================================================
exports.stripeWebhook = async (req, res) => {
  let event;

  try {
    const sig = req.headers["stripe-signature"];

    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const data = event.data.object;

    const SubscriptionModel = require("../../models/shipper/subscriptionModel");

    switch (event.type) {
      // ================= ACCOUNT UPDATED =================
      case "account.updated": {
        const shipper = await Shipper.findOne({
          stripeAccountId: data.id,
        });

        if (shipper) {
          shipper.stripeChargesEnabled = data.charges_enabled;
          shipper.stripePayoutsEnabled = data.payouts_enabled;
          shipper.stripeOnboardingCompleted = data.details_submitted;

          shipper.stripeVerified =
            data.details_submitted &&
            data.charges_enabled &&
            data.payouts_enabled;

          await shipper.save();
        }
        break;
      }

      // ================= PAYMENT SUCCESS =================
      case "payment_intent.succeeded": {
        const quoteId = data.metadata?.quoteId;

        if (quoteId) {
          const quote = await ShipmentQuote.findByIdAndUpdate(
            quoteId,
            {
              paymentStatus: "paid",
              paidAt: new Date(),
              stripePaymentIntentId: data.id,
            },
            { new: true }
          )
            .populate({
              path: "shipment",
              select: "shipmentCode customer pickupLocation deliveryLocation pickupDateRange deliveryDateRange horses",
              populate: { path: "customer", select: "email" },
            })
            .populate("shipper", "name email companyName");

          if (quote?.shipment?.customer?.email && !quote.paymentReceiptEmailSentAt && !quote.paymentReceiptEmailQueuedAt) {
            const claimTime = new Date();
            const claim = await ShipmentQuote.updateOne(
              { _id: quote._id, paymentReceiptEmailSentAt: null, paymentReceiptEmailQueuedAt: null },
              { $set: { paymentReceiptEmailQueuedAt: claimTime } }
            );

            if (claim.modifiedCount === 1) {
              const summary = buildShipmentReceiptSummary(quote);
              const amount = new Intl.NumberFormat("en-US", {
                style: "currency",
                currency: String(quote.currency || "USD").toUpperCase(),
              }).format(Number(quote.totalPrice || 0));
              const receiptUrl = `${buildFrontendUrl("/login")}`;
              const mail = {
                from: process.env.EMAIL_FROM || `"HorseShipt" <${process.env.EMAIL_USER}>`,
                to: quote.shipment.customer.email,
                subject: `Payment receipt for ${quote.shipment.shipmentCode || "your shipment"}`,
                text: `Your payment of ${amount} was successful.\n\n${summary}`,
                html: baseTemplate({
                  title: "Payment received",
                  preheader: `Your payment of ${amount} was successful.`,
                  body: `<p>Your payment of <strong>${escapeHtml(amount)}</strong> was successful.</p><pre style="white-space:pre-wrap;font:inherit;line-height:1.6;">${escapeHtml(summary)}</pre>`,
                  buttonText: "Sign in to view shipment",
                  buttonUrl: receiptUrl,
                }),
              };

              try {
                if (queueEnabled()) {
                  await enqueueEmail(mail, { idempotencyKey: `payment-receipt:${data.id}` });
                } else {
                  const port = Number(process.env.EMAIL_PORT) || 465;
                  const transporter = nodemailer.createTransport({
                    host: process.env.EMAIL_HOST,
                    port,
                    secure: port === 465,
                    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
                  });
                  await transporter.sendMail(mail);
                  await ShipmentQuote.updateOne(
                    { _id: quote._id, paymentReceiptEmailQueuedAt: claimTime },
                    { $set: { paymentReceiptEmailSentAt: new Date() } }
                  );
                }
              } catch (emailError) {
                await ShipmentQuote.updateOne(
                  { _id: quote._id, paymentReceiptEmailQueuedAt: claimTime },
                  { $set: { paymentReceiptEmailQueuedAt: null } }
                );
                throw emailError;
              }
            }
          }

          // Record the actual Stripe processing fee as soon as the payment succeeds.
          // This is accounting-only; the existing payout calculation still runs later.
          if (quote && Number(quote.stripeFee || 0) === 0) {
            try {
              const paymentIntent = await stripe.paymentIntents.retrieve(data.id, {
                expand: ["latest_charge.balance_transaction"],
              });
              const balanceTransaction =
                paymentIntent.latest_charge?.balance_transaction;

              if (
                balanceTransaction &&
                typeof balanceTransaction === "object" &&
                Number.isFinite(balanceTransaction.fee)
              ) {
                await ShipmentQuote.updateOne(
                  { _id: quoteId, stripeFee: 0 },
                  {
                    $set: {
                      stripeFee: balanceTransaction.fee / 100,
                      payoutCurrency:
                        balanceTransaction.currency?.toUpperCase?.() ||
                        quote.currency ||
                        "USD",
                    },
                  }
                );
              }
            } catch (feeError) {
              // Don't fail/retry a successful payment webhook because fee lookup failed.
              // Existing payout processing also retrieves and stores the actual fee.
              
            }
          }

          sendAdminNotification({
            title: "Payment received",
            message: `Payment received for shipment ${
              quote?.shipment?.shipmentCode || quote?.shipment?._id || quoteId
            }.`,
            event: "horse_shipt:payment_received",
            type: "payment_received",
            data: {
              quoteId,
              shipmentId: quote?.shipment?._id,
              shipmentCode: quote?.shipment?.shipmentCode,
              shipperId: quote?.shipper?._id,
              amount: quote?.totalPrice,
              currency: quote?.currency,
              stripePaymentIntentId: data.id,
            },
          }).catch((error) =>
            undefined
          );
        }
        break;
      }

      // ================= PAYMENT FAILED =================
      case "payment_intent.payment_failed": {
        const quoteId = data.metadata?.quoteId;

        if (quoteId) {
          await ShipmentQuote.findByIdAndUpdate(quoteId, {
            paymentStatus: "failed",
          });
        }
        break;
      }

      // ================= TRANSFER CREATED =================
      case "transfer.created": {
        const quoteId = data.metadata?.quoteId;

        if (quoteId) {
          await ShipmentQuote.findByIdAndUpdate(quoteId, {
            stripeTransferId: data.id,
          });
        }
        break;
      }

      // ================= SUBSCRIPTION CREATE / UPDATE =================
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const subscription = data;

        const shipper = await Shipper.findOne({
          stripeCustomerId: subscription.customer,
        });

        if (!shipper) {
          break;
        }

        const price = subscription.items?.data?.[0]?.price || {};

        const updateData = {
          shipperId: shipper._id,
          stripeSubscriptionId: subscription.id,
          stripeCustomerId: subscription.customer,
          stripePriceId: price.id,

          planName: price.product?.name || "Subscription",
          interval: price.recurring?.interval || "month",

          amount: price?.unit_amount / 100 || 0,
          currency: price?.currency,

          status: subscription.status,

          currentPeriodStart: subscription.current_period_start
            ? new Date(subscription.current_period_start * 1000)
            : null,

          currentPeriodEnd: subscription.current_period_end
            ? new Date(subscription.current_period_end * 1000)
            : null,

          trialStart: subscription.trial_start
            ? new Date(subscription.trial_start * 1000)
            : null,

          trialEnd: subscription.trial_end
            ? new Date(subscription.trial_end * 1000)
            : null,

          canceledAt: subscription.canceled_at
            ? new Date(subscription.canceled_at * 1000)
            : null,

          cancelAtPeriodEnd: subscription.cancel_at_period_end || false,
        };

        await SubscriptionModel.findOneAndUpdate(
          { stripeSubscriptionId: subscription.id },
          updateData,
          { upsert: true, new: true }
        );

        // update shipper
        shipper.subscriptionStatus = subscription.status;

        // mark trial used
        if (subscription.trial_start || subscription.trial_end) {
          shipper.hasUsedTrial = true;
        }

        await shipper.save();

        break;
      }

      // ================= SUBSCRIPTION DELETED =================
      case "customer.subscription.deleted": {
        const subscription = data;

        await SubscriptionModel.findOneAndUpdate(
          { stripeSubscriptionId: subscription.id },
          {
            status: "canceled",
            canceledAt: new Date(),
            cancelAtPeriodEnd: false,
          }
        );

        break;
      }

      // ================= INVOICE PAID =================
      case "invoice.paid": {
        const invoice = data;

        const sub = await SubscriptionModel.findOne({
          stripeSubscriptionId: invoice.subscription,
        });

        if (sub) {
          sub.status = "active";
          sub.lastPaymentDate = new Date();

          const periodEnd = invoice.lines?.data?.[0]?.period?.end;

          if (periodEnd) {
            sub.nextBillingDate = new Date(periodEnd * 1000);
            sub.currentPeriodEnd = new Date(periodEnd * 1000);
          }

          await sub.save();
        }

        break;
      }

      // ================= INVOICE FAILED =================
      case "invoice.payment_failed": {
        const invoice = data;

        const sub = await SubscriptionModel.findOne({
          stripeSubscriptionId: invoice.subscription,
        });

        if (sub) {
          sub.status = "past_due";
          await sub.save();

          const shipper = await Shipper.findById(sub.shipperId);

          if (shipper) {
            shipper.accountStatus = "RESTRICTED";
            await shipper.save();
          }
        }

        break;
      }

      default:
    }

    return res.json({ received: true });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      error: "Webhook processing failed",
    });
  }
};

// ==========================================================
// CREATE STRIPE CUSTOMER (FOR SHIPPER CARD STORAGE)
// ==========================================================
exports.createStripeCustomer = async (req, res) => {
  try {
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    // Already exists
    if (shipper.stripeCustomerId) {
      return res.json({
        success: true,
        message: apiResponse.CUSTOMER_ALREADY_EXISTS,
        stripeCustomerId: shipper.stripeCustomerId,
      });
    }

    const customer = await stripe.customers.create({
      email: shipper.email,
      name: shipper.name,
      metadata: {
        shipperId: shipper._id.toString(),
      },
    });

    shipper.stripeCustomerId = customer.id;
    await shipper.save();

    res.json({
      success: true,
      stripeCustomerId: customer.id,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// ==========================================================
// CREATE SETUP INTENT (ADD CARD)
// ==========================================================
exports.createSetupIntent = async (req, res) => {
  try {
    const shipper = req.user;

    // ---------------- CHECK SHIPPER ----------------
    if (!shipper) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    // ---------------- ENSURE STRIPE CUSTOMER ----------------
    let stripeCustomerId = shipper.stripeCustomerId;

    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: shipper.email,
        name: shipper.name,
      });

      stripeCustomerId = customer.id;

      // save to DB
      shipper.stripeCustomerId = stripeCustomerId;
      await shipper.save();
    }

    // ---------------- CREATE SETUP INTENT ----------------
    const setupIntent = await stripe.setupIntents.create({
      customer: stripeCustomerId,
      payment_method_types: ["card"],
    });

    return res.json({
      success: true,
      clientSecret: setupIntent.client_secret,
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_CREATE_SETUPINTENT,
      error: error.message,
    });
  }
};

// ==========================================================
// SAVE PAYMENT METHOD
// ==========================================================
exports.savePaymentMethod = async (req, res) => {
  try {
    const { paymentMethodId } = req.body;

    const shipper = await Shipper.findById(req.user.id);

    if (!shipper || !shipper.stripeCustomerId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.STRIPE_CUSTOMER_NOT_FOUND,
      });
    }

    const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);

    if (
      paymentMethod.customer &&
      paymentMethod.customer !== shipper.stripeCustomerId
    ) {
      return res.status(400).json({
        success: false,
        message: apiResponse.PAYMENT_METHOD_BELONGS_TO_ANOTHER_STRIPE_CUSTOMER,
      });
    }

    if (!paymentMethod.customer) {
      await stripe.paymentMethods.attach(paymentMethodId, {
        customer: shipper.stripeCustomerId,
      });
    }

    // Set default
    await stripe.customers.update(shipper.stripeCustomerId, {
      invoice_settings: {
        default_payment_method: paymentMethodId,
      },
    });

    // Save card info
    shipper.paymentMethodId = paymentMethodId;
    shipper.cardLast4 = paymentMethod.card.last4;
    shipper.cardBrand = paymentMethod.card.brand;
    shipper.cardExpMonth = paymentMethod.card.exp_month;
    shipper.cardExpYear = paymentMethod.card.exp_year;

    if (shipper.accountStatus === "RESTRICTED") {

      shipper.accountStatus = "ACTIVE";
      shipper.lastPaymentFailure = null;
      shipper.paymentFailureReason = null;
    }

    await shipper.save();

    res.json({
      success: true,
      message:
        apiResponse.CARD_SAVED_SUCCESSFULLY_ACCOUNT_ACTIVATED_IF_PREVIOUSLY_RESTRICTED,
      cardBrand: shipper.cardBrand,
      cardLast4: shipper.cardLast4,
      cardExpMonth: shipper.cardExpMonth,
      cardExpYear: shipper.cardExpYear,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// ==========================================================
// CHECK PAYMENT STATUS
// ==========================================================
exports.getPaymentStatus = async (req, res) => {
  try {
    const shipper = await Shipper.findById(req.user.id)
      .select("paymentMethodId cardLast4 cardBrand")
      .lean();

    res.json({
      success: true,
      hasCard: !!shipper.paymentMethodId,
      cardLast4: shipper.cardLast4 || null,
      cardBrand: shipper.cardBrand || null,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

exports.createSubscription = async (req, res) => {
  try {
    const { withTrial = true, planType = "daily", priceId } = req.body;

    const selectedPlan = await getSelectedSubscriptionPlan({ planType, priceId });

    if (!selectedPlan?.priceId) {
      return res.status(400).json({
        success: false,
        message: `${normalizePlanType(planType)} price is not configured or active.`,
      });
    }

    const shipper = await Shipper.findById(req.user.id);

    if (!shipper) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    if (!shipper.stripeCustomerId || !shipper.paymentMethodId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.CUSTOMER_OR_PAYMENT_METHOD_NOT_FOUND,
      });
    }

    // ============================
    // CHECK STRIPE SUBSCRIPTIONS
    // ============================
    const stripeSubs = await stripe.subscriptions.list({
      customer: shipper.stripeCustomerId,
      status: "all",
      limit: 100,
      expand: ["data.items.data.price"],
    });

    const nowTs = Math.floor(Date.now() / 1000);

    const existingLiveSub = stripeSubs.data.find((sub) => {
      if (!LIVE_SUBSCRIPTION_STATUSES.includes(sub.status)) return false;
      if (sub.status === "incomplete_expired" || sub.status === "canceled") {
        return false;
      }

      const stillInPeriod =
        !sub.current_period_end || sub.current_period_end > nowTs;
      const cancelStillValid =
        sub.cancel_at_period_end &&
        sub.current_period_end &&
        sub.current_period_end > nowTs;

      return stillInPeriod || cancelStillValid;
    });

    if (existingLiveSub) {
      const price = existingLiveSub.items?.data?.[0]?.price || {};
      const existingPlanType = getPlanTypeFromSubscriptionPrice(price);
      await subscriptionModel.findOneAndUpdate(
        { stripeSubscriptionId: existingLiveSub.id },
        {
          shipperId: shipper._id,
          stripeCustomerId: shipper.stripeCustomerId,
          stripeSubscriptionId: existingLiveSub.id,
          stripePriceId: price.id || null,
          planName: price.product?.name || "Subscription",
          planType: existingPlanType,
          amount: price?.unit_amount ? price.unit_amount / 100 : 0,
          currency: price?.currency || "usd",
          interval: price.recurring?.interval || "month",
          status: existingLiveSub.status,
          trialStart: existingLiveSub.trial_start
            ? new Date(existingLiveSub.trial_start * 1000).toISOString()
            : null,
          trialEnd: existingLiveSub.trial_end
            ? new Date(existingLiveSub.trial_end * 1000).toISOString()
            : null,
          currentPeriodStart: existingLiveSub.current_period_start
            ? new Date(existingLiveSub.current_period_start * 1000).toISOString()
            : null,
          currentPeriodEnd: existingLiveSub.current_period_end
            ? new Date(existingLiveSub.current_period_end * 1000).toISOString()
            : null,
          cancelAtPeriodEnd: existingLiveSub.cancel_at_period_end || false,
          canceledAt: existingLiveSub.canceled_at
            ? new Date(existingLiveSub.canceled_at * 1000).toISOString()
            : null,
        },
        { upsert: true, new: true }
      );

      return res.status(400).json({
        success: false,
        code: "SUBSCRIPTION_ALREADY_EXISTS",
        message:
          apiResponse.A_LIVE_STRIPE_SUBSCRIPTION_ALREADY_EXISTS_FOR_THIS_SHIPPER_PLEASE_USE_TH,
        data: {
          stripeSubscriptionId: existingLiveSub.id,
          status: existingLiveSub.status,
          currentPeriodEnd: existingLiveSub.current_period_end
            ? new Date(existingLiveSub.current_period_end * 1000).toISOString()
            : null,
          trialEnd: existingLiveSub.trial_end
            ? new Date(existingLiveSub.trial_end * 1000).toISOString()
            : null,
          cancelAtPeriodEnd: existingLiveSub.cancel_at_period_end || false,
        },
      });
    }

    // ============================
    // CLEAN OLD DB RECORDS
    // ============================
    await subscriptionModel.updateMany(
      {
        shipperId: shipper._id,
        status: { $in: ["active", "trialing"] },
      },
      {
        status: "canceled",
        cancelAtPeriodEnd: false,
      }
    );

    // ============================
    // CHECK TRIAL HISTORY
    // ============================
    const priorTrialSubscription = await subscriptionModel.findOne({
      shipperId: shipper._id,
      $or: [{ trialStart: { $ne: null } }, { trialEnd: { $ne: null } }],
    });

    const hasUsedTrialBefore =
      shipper.hasUsedTrial || Boolean(priorTrialSubscription);

    // ============================
    // CREATE STRIPE SUBSCRIPTION
    // ============================
    const subscriptionData = {
      customer: shipper.stripeCustomerId,
      items: [{ price: selectedPlan.priceId }],
      default_payment_method: shipper.paymentMethodId,
      metadata: {
        shipperId: shipper._id.toString(),
        email: shipper.email,
        plan: selectedPlan.planType,
        priceId: selectedPlan.priceId,
      },
    };

    const trialDays = getTrialDaysForPlan(selectedPlan.planType);

    if (withTrial && !hasUsedTrialBefore && trialDays > 0) {
      subscriptionData.trial_period_days = trialDays;
    }

    const subscription = await stripe.subscriptions.create(subscriptionData);

    const price = subscription.items.data[0].price;

    // ============================
    // DATES
    // ============================
    const trialStart = subscription.trial_start
      ? new Date(subscription.trial_start * 1000).toISOString()
      : null;

    const trialEnd = subscription.trial_end
      ? new Date(subscription.trial_end * 1000).toISOString()
      : null;

    const currentPeriodStart = subscription.current_period_start
      ? new Date(subscription.current_period_start * 1000).toISOString()
      : trialStart;

    const currentPeriodEnd = subscription.current_period_end
      ? new Date(subscription.current_period_end * 1000).toISOString()
      : trialEnd;

    // ============================
    // SAVE DB
    // ============================
    const newSubscription = await subscriptionModel.create({
      shipperId: shipper._id,
      stripeCustomerId: shipper.stripeCustomerId,
      stripeSubscriptionId: subscription.id,
      stripePriceId: price.id,
      planName: selectedPlan.productName,
      planType: selectedPlan.planType,
      amount: price.unit_amount / 100,
      currency: price.currency,
      interval: price.recurring?.interval || selectedPlan.planType,
      status: subscription.status,
      trialStart,
      trialEnd,
      currentPeriodStart,
      currentPeriodEnd,
      cancelAtPeriodEnd: false,
    });

    // ============================
    // MARK TRIAL USED
    // ============================
    if (subscription.trial_start || subscription.trial_end) {
      shipper.hasUsedTrial = true;
      await shipper.save();
    }

    // ============================
    // SEND EMAIL (IMPORTANT FIX)
    // ============================
    await sendSubscriptionEmail({
      shipperId: shipper._id,
      planName: selectedPlan.productName,
      amount: price.unit_amount / 100,
      trialEnd,
    });

    // ============================
    // RESPONSE
    // ============================
    return res.json({
      success: true,
      message: apiResponse.MONTHLY_SUBSCRIPTION_CREATED_SUCCESSFULLY,
      data: {
        subscriptionId: newSubscription._id,
        stripeSubscriptionId: subscription.id,
        status: subscription.status,
        plan: selectedPlan.planType,
        priceId: selectedPlan.priceId,
        trialStart,
        trialEnd,
        currentPeriodStart,
        currentPeriodEnd,
        trialApplied: !!subscription.trial_start,
      },
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
// =========================================================
// CANCEL SUBSCRIPTION
// =========================================================

exports.cancelSubscription = async (req, res) => {
  try {
    const { reason = "User requested" } = req.body;

    const shipper = await Shipper.findById(req.user.id);

    if (!shipper) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    const subscription = await subscriptionModel.findOne({
      shipperId: shipper._id,
      status: { $in: ["active", "trialing", "past_due"] },
    });

    if (!subscription) {
      return res.status(404).json({
        success: false,
        message: apiResponse.NO_ACTIVE_SUBSCRIPTION_FOUND,
      });
    }

    const stripeSub = await stripe.subscriptions.retrieve(
      subscription.stripeSubscriptionId
    );

    if (!stripeSub) {
      return res.status(404).json({
        success: false,
        message: apiResponse.STRIPE_SUBSCRIPTION_NOT_FOUND,
      });
    }

    // ============================
    // CASE 2: ALREADY CANCELED
    // ============================
    if (stripeSub.status === "canceled") {
      return res.json({
        success: true,
        message: apiResponse.SUBSCRIPTION_ALREADY_CANCELED,
        data: {
          status: "canceled",
        },
      });
    }

    // ============================
    // CASE 3: ACTIVE / PAST DUE SUBSCRIPTION
    // ============================
    const updatedStripeSub = await stripe.subscriptions.update(
      subscription.stripeSubscriptionId,
      {
        cancel_at_period_end: true,
      }
    );

    subscription.status = updatedStripeSub.status;
    subscription.cancelAtPeriodEnd = true;
    subscription.canceledAt = new Date().toISOString();
    subscription.cancelReason = reason;

    await subscription.save();

    return res.json({
      success: true,
      message: apiResponse.SUBSCRIPTION_WILL_BE_CANCELED_AT_THE_END_OF_BILLING_CYCLE,

      data: {
        plan: getStoredSubscriptionPlanType(subscription),
        status: subscription.status,
        cancelAtPeriodEnd: true,
        accessValidTill: stripeSub.status === "trialing"
          ? subscription.trialEnd
          : subscription.currentPeriodEnd,
      },
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// GET PLAN DETAILS

// ============================
// HELPERS (TOP pe add kar)
// ============================
const formatToUSDateTime = (timestamp) => {
  if (!timestamp) return null;

  return new Date(timestamp * 1000).toLocaleString("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const toISO = (timestamp) => {
  if (!timestamp) return null;
  return new Date(timestamp * 1000).toISOString();
};

// ============================
// UPDATED FUNCTION
// ============================
exports.getSubscriptionPlan = async (req, res) => {
  try {
    // ============================
    // GET USER
    // ============================
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper) {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    const activePlans = await getActiveSubscriptionPlansFromStripe();

    // ============================
    // TRIAL CHECK (FIXED)
    // ============================
    const priorTrialSubscription = await subscriptionModel
      .findOne({
        shipperId: shipper._id,
        $or: [{ trialStart: { $ne: null } }, { trialEnd: { $ne: null } }],
      })
      .lean();

    const hasUsedTrial =
      shipper.hasUsedTrial === true || Boolean(priorTrialSubscription);

    let currentPlanType = null;
    let trialDays = hasUsedTrial ? 0 : getTrialDaysForPlan("daily");

    // ============================
    // DEFAULT VALUES
    // ============================
    let nextBillingDate = null;
    let subscriptionStatus = null;
    let cancelAtPeriodEnd = false;
    let subscriptionEndDate = null;
    let trialActive = false;
    let remainingTrialDays = 0;
    let trialEndDate = null;

    // ============================
    // GET ACTIVE SUBSCRIPTION
    // ============================
    const dbSub = await subscriptionModel.findOne({
      shipperId: shipper._id,
      status: { $in: ["active", "trialing", "past_due"] },
    });

    if (dbSub?.stripeSubscriptionId) {
      let sub = await stripe.subscriptions.retrieve(
        dbSub.stripeSubscriptionId,
        { expand: ["items.data.price"] }
      );
      let price = sub.items?.data?.[0]?.price || {};
      currentPlanType = getPlanTypeFromSubscriptionPrice(price);
      sub = await syncTrialEndForPlan(sub, currentPlanType);
      price = sub.items?.data?.[0]?.price || price;
      currentPlanType = getPlanTypeFromSubscriptionPrice(price);
      const configuredTrialDays = getTrialDaysForPlan(currentPlanType);

      if (!hasUsedTrial) {
        trialDays = configuredTrialDays;
      }

      subscriptionStatus = sub.status;
      cancelAtPeriodEnd = sub.cancel_at_period_end || false;

      if (sub.status === "trialing" && sub.trial_end) {
        const nowTs = Math.floor(Date.now() / 1000);
        remainingTrialDays = Math.max(
          Math.ceil((sub.trial_end - nowTs) / (60 * 60 * 24)),
          0
        );
        trialActive = remainingTrialDays > 0;
        trialDays = remainingTrialDays || configuredTrialDays;

        const trialDateObj = new Date(sub.trial_end * 1000);
        trialEndDate = {
          iso: trialDateObj.toISOString(),
          us: trialDateObj.toLocaleString("en-US", {
            month: "short",
            day: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }),
        };
      }

      // ============================
      // NEXT BILLING DATE
      // ============================
      let rawNext =
        sub.status === "trialing"
          ? sub.trial_end
          : sub.items?.data?.[0]?.current_period_end ||
            sub.current_period_end ||
            null;

      if (rawNext) {
        const dateObj = new Date(rawNext * 1000);

        nextBillingDate = {
          iso: dateObj.toISOString(),
          us: dateObj.toLocaleString("en-US", {
            month: "short",
            day: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }),
        };
      }

      // ============================
      // CANCEL DATE
      // ============================
      if (sub.cancel_at_period_end && sub.current_period_end) {
        const dateObj = new Date(sub.current_period_end * 1000);

        subscriptionEndDate = {
          iso: dateObj.toISOString(),
          us: dateObj.toLocaleString("en-US", {
            month: "short",
            day: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }),
        };
      }

      // ============================
      // FULLY CANCELED
      // ============================
      if (sub.status === "canceled") {
        const rawEnd = sub.canceled_at || sub.current_period_end;

        if (rawEnd) {
          const dateObj = new Date(rawEnd * 1000);

          subscriptionEndDate = {
            iso: dateObj.toISOString(),
            us: dateObj.toLocaleString("en-US", {
              month: "short",
              day: "2-digit",
              year: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }),
          };
        }
      }

      await subscriptionModel.findOneAndUpdate(
        { stripeSubscriptionId: sub.id },
        {
          planName: price.product?.name || dbSub.planName || "Subscription",
          planType: currentPlanType,
          amount: price?.unit_amount ? price.unit_amount / 100 : dbSub.amount,
          currency: price?.currency || dbSub.currency || "usd",
          interval: price.recurring?.interval || dbSub.interval || "month",
          status: sub.status,
          cancelAtPeriodEnd,
          trialEnd: sub.trial_end
            ? new Date(sub.trial_end * 1000).toISOString()
            : dbSub.trialEnd,
          currentPeriodEnd: sub.current_period_end
            ? new Date(sub.current_period_end * 1000).toISOString()
            : dbSub.currentPeriodEnd,
        },
        { new: true }
      );
    }

    // ============================
    // RESPONSE
    // ============================
    return res.json({
      success: true,
      data: {
        monthly: activePlans.monthly,
        trialDays,
        hasUsedTrial,
        trialEligible: trialActive || !hasUsedTrial,
        trialActive,
        remainingTrialDays,
        trialEndDate,
        currency:
          activePlans.daily?.currency ||
          activePlans.monthly?.currency ||
          activePlans.yearly?.currency ||
          "usd",
        daily: activePlans.daily,
        yearly: activePlans.yearly,
        plans: activePlans.plans,

        subscriptionStatus,
        planType: currentPlanType,
        nextBillingDate,

        cancelAtPeriodEnd,
        subscriptionEndDate,
      },
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
// GET CURRENT SHIPPER SUBSCRIPTION
exports.getShipperSubscriptionStatus = async (req, res) => {
  try {
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper || !shipper.stripeCustomerId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND_OR_STRIPE_CUSTOMER_MISSING,
      });
    }

    // =======================
    // FETCH SUBSCRIPTIONS
    // =======================
    const subscriptions = await stripe.subscriptions.list({
      customer: shipper.stripeCustomerId,
      limit: 10,
      expand: ["data.items.data.price"],
    });

    const nowTs = Math.floor(Date.now() / 1000);

    // =======================
    // PICK CURRENT SUB (FIXED LOGIC)
    // =======================
    let currentSub =
      subscriptions.data.find((sub) => {
        const isValidStatus = ["active", "trialing", "past_due"].includes(
          sub.status
        );

        const stillValid =
          sub.current_period_end && sub.current_period_end > nowTs;

        return isValidStatus || (sub.cancel_at_period_end && stillValid);
      }) || null;

    if (!currentSub) {
      return res.json({
        success: true,
        hasSubscription: false,
        status: "none",
        planType: null,
        hasAccess: false,
        needsSubscription: true,
      });
    }

    let price = currentSub.items?.data?.[0]?.price || {};
    let currentPlanType = getPlanTypeFromSubscriptionPrice(price);
    currentSub = await syncTrialEndForPlan(currentSub, currentPlanType);
    price = currentSub.items?.data?.[0]?.price || price;
    currentPlanType = getPlanTypeFromSubscriptionPrice(price);

    // =======================
    // DATES
    // =======================
    const currentPeriodStart = currentSub.current_period_start
      ? new Date(currentSub.current_period_start * 1000).toISOString()
      : currentSub.trial_start
      ? new Date(currentSub.trial_start * 1000).toISOString()
      : null;

    const currentPeriodEnd = currentSub.current_period_end
      ? new Date(currentSub.current_period_end * 1000).toISOString()
      : currentSub.trial_end
      ? new Date(currentSub.trial_end * 1000).toISOString()
      : null;

    const trialEnd = currentSub.trial_end
      ? new Date(currentSub.trial_end * 1000).toISOString()
      : null;

    const canceledAt = currentSub.canceled_at
      ? new Date(currentSub.canceled_at * 1000).toISOString()
      : null;

    // =======================
    // TRIAL LOGIC (SAFE FIX)
    // =======================
    let remainingTrialDays = 0;
    let trialActive = false;

    if (
      currentSub.status === "trialing" &&
      currentSub.trial_end &&
      currentSub.trial_end > nowTs
    ) {
      remainingTrialDays = Math.ceil(
        (currentSub.trial_end - nowTs) / (60 * 60 * 24)
      );

      trialActive = remainingTrialDays > 0;
    }

    // =======================
    // ACCESS LOGIC (FIXED)
    // =======================
    const isCanceled = currentSub.status === "canceled";
    const cancelAtPeriodEnd = currentSub.cancel_at_period_end || false;

    const hasAccess =
      currentSub.status === "active" ||
      currentSub.status === "trialing" ||
      (cancelAtPeriodEnd && currentSub.current_period_end > nowTs);

    // =======================
    // DB SYNC
    // =======================
    await subscriptionModel.findOneAndUpdate(
      { stripeSubscriptionId: currentSub.id },
      {
        shipperId: shipper._id,
        stripeCustomerId: shipper.stripeCustomerId,
        stripeSubscriptionId: currentSub.id,
        stripePriceId: price.id,

        planName: price.product?.name || "Subscription",
        planType: currentPlanType,
        amount: price?.unit_amount / 100 || 0,
        currency: price?.currency || "usd",
        interval: price.recurring?.interval || "month",

        status: currentSub.status,

        trialStart: currentSub.trial_start
          ? new Date(currentSub.trial_start * 1000).toISOString()
          : null,

        trialEnd,

        currentPeriodStart,
        currentPeriodEnd,

        cancelAtPeriodEnd,
        canceledAt,
      },
      { upsert: true, new: true }
    );

    // =======================
    // RESPONSE
    // =======================
    return res.json({
      success: true,

      hasSubscription: true,
      status: currentSub.status,
      planType: currentPlanType,

      hasAccess,

      trialActive,
      remainingTrialDays,

      trialEnd,
      currentPeriodStart,
      currentPeriodEnd,

      cancelAtPeriodEnd,
      canceledAt,

      isTrialing: currentSub.status === "trialing",
      isActive: currentSub.status === "active",
      isPastDue: currentSub.status === "past_due",

      isCanceled,
      needsRenewal: currentSub.status === "past_due",
      needsSubscription: !hasAccess,
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
exports.getBillingHistory = async (req, res) => {
  try {
    const shipper = await Shipper.findById(req.user.id);

    if (!shipper || !shipper.stripeCustomerId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPPER_OR_STRIPE_CUSTOMER_NOT_FOUND,
      });
    }

    // ============================
    // PARALLEL CALLS ⚡
    // ============================
    const [invoices, charges] = await Promise.all([
      stripe.invoices.list({
        customer: shipper.stripeCustomerId,
        limit: 20,
      }),

      stripe.charges.list({
        customer: shipper.stripeCustomerId,
        limit: 20,
      }),
    ]);

    // ⚠️ payouts optional (only if using Stripe Connect)
    let payouts = { data: [] };
    try {
      payouts = await stripe.payouts.list({ limit: 20 });
    } catch (err) {
      
    }

    // ============================
    // FORMAT INVOICES (SUBSCRIPTION)
    // ============================
    const invoiceById = new Map(invoices.data.map((inv) => [inv.id, inv]));

    const subscriptionData = invoices.data.map((inv) => {
      const linePrice = inv.lines?.data?.[0]?.price || {};
      const planType = getPlanTypeFromSubscriptionPrice(linePrice);
      const linePeriod = inv.lines?.data?.[0]?.period || {};
      const periodStart = linePeriod.start || inv.period_start;
      const periodEnd = linePeriod.end || inv.period_end;
      const stripeSubscriptionId = getInvoiceSubscriptionId(inv);
      const amount = inv.amount_paid / 100;
      const isNoChargeInvoice = amount === 0;
      const isSubscriptionCreate = inv.billing_reason === "subscription_create";
      const isTrialInvoice = isNoChargeInvoice && isSubscriptionCreate;

      return {
        id: inv.id,
        stripeSubscriptionId,

        planType,

        amount,
        currency: inv.currency,

        status: inv.status,
        billingReason: inv.billing_reason,
        displayType: isTrialInvoice ? "trial" : "invoice",
        title: isTrialInvoice ? "Free trial started" : "Subscription invoice",
        description: isTrialInvoice
          ? "No payment was charged for this invoice."
          : "Subscription invoice generated by Stripe.",
        isTrialInvoice,
        isNoChargeInvoice,

        createdAt: new Date(inv.created * 1000),

        periodStart: periodStart ? new Date(periodStart * 1000) : null,

        periodEnd: periodEnd ? new Date(periodEnd * 1000) : null,

        paid: inv.paid,

        paidAt: inv.status_transitions?.paid_at
          ? new Date(inv.status_transitions.paid_at * 1000)
          : null,

        invoicePdf: inv.invoice_pdf,
        hostedInvoiceUrl: inv.hosted_invoice_url,
      };
    });

    // ============================
    // FORMAT CHARGES (PAYMENTS)
    // ============================
    const paymentData = charges.data.map((ch) => ({
      id: ch.id,
      stripeSubscriptionId: getInvoiceSubscriptionId(
        invoiceById.get(normalizeStripeId(ch.invoice))
      ),

      planType: getPlanTypeFromSubscriptionPrice(
        invoiceById.get(normalizeStripeId(ch.invoice))?.lines?.data?.[0]?.price
      ),

      amount: ch.amount / 100,
      currency: ch.currency,

      status: ch.status,
      paid: ch.paid,
      refunded: ch.refunded,

      createdAt: new Date(ch.created * 1000),

      receiptUrl: ch.receipt_url,
      invoiceId: ch.invoice,
      title: "Card payment receipt",
      description: "Card charge collected by Stripe for a paid invoice.",

      paymentMethod: ch.payment_method_details?.type,
      cardBrand: ch.payment_method_details?.card?.brand,
      last4: ch.payment_method_details?.card?.last4,
    }));

    // ============================
    // FORMAT PAYOUTS (OPTIONAL)
    // ============================
    const payoutData = payouts.data.map((po) => ({
      id: po.id,
      amount: po.amount / 100,
      currency: po.currency,

      status: po.status,

      arrivalDate: new Date(po.arrival_date * 1000),
      createdAt: new Date(po.created * 1000),

      method: po.method,
    }));

    // ============================
    // FINAL RESPONSE
    // ============================
    return res.json({
      success: true,

      data: {
        planType: "subscription",

        subscriptions: subscriptionData,
        payments: paymentData,
        payouts: payoutData,
      },
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
