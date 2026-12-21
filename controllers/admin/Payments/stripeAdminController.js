const { apiResponse } = require("../../../responses/api.response");
const Stripe = require("stripe");
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const ShipmentQuote = require("../../../models/shipper/ShipmentQuote");
const PlatformSettings = require("../../../models/admin/payment/platformSettings");
const Subscription = require("../../../models/shipper/subscriptionModel");
const { buildPaginationMeta } = require("../../../utils/adminQuery");
const memoizeAsync = require("../../../utils/memoizeAsync");

// Stripe balance reads are network calls; share in-flight requests and briefly
// reuse the result across the dashboard's balance and transfer report panels.
const loadStripeBalance = memoizeAsync(() => stripe.balance.retrieve(), { ttlMs: 15000, maxEntries: 1 });
const loadStripeTransactions = memoizeAsync(
  (params) => stripe.balanceTransactions.list(params),
  { ttlMs: 10000, maxEntries: 16 }
);
const loadPlatformSettings = memoizeAsync(
  () => PlatformSettings.findOne().lean(),
  { ttlMs: 15000, maxEntries: 1 }
);
const loadTransferQuoteAggregate = memoizeAsync(
  (pipeline) => ShipmentQuote.aggregate(pipeline),
  { ttlMs: 10000, maxEntries: 32 }
);
const loadTransferSubscriptionAggregate = memoizeAsync(
  (pipeline) => Subscription.aggregate(pipeline),
  { ttlMs: 10000, maxEntries: 16 }
);
const loadRecentTransferredQuotes = memoizeAsync(
  (match) => ShipmentQuote.find(match)
    .select("shipper shipment totalPrice platformFee currency paidAt paymentReleasedAt updatedAt stripePaymentIntentId stripeTransferId")
    .populate("shipper", "name email companyName")
    .sort({ paymentReleasedAt: -1, updatedAt: -1 })
    .limit(10)
    .lean(),
  { ttlMs: 10000, maxEntries: 16 }
);

const centsToMoney = (amount = 0) => Math.round(amount) / 100;

const normalizeAmountToCents = (amount) => Math.round(Number(amount) * 100);

const sumStripeBalance = (items = []) =>
  items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);

const parseDateBoundary = (value, boundary = "start") => {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (boundary === "end") date.setUTCHours(23, 59, 59, 999);
  return date;
};

const getDateBounds = (query = {}) => {
  const startDate = parseDateBoundary(query.startDate, "start");
  const endDate = parseDateBoundary(query.endDate, "end");

  if (startDate && endDate && startDate <= endDate) {
    return { startDate, endDate, hasCustomRange: true };
  }

  return { startDate: null, endDate: null, hasCustomRange: false };
};

const buildMongoDateWindow = (startDate, endDate) => {
  const window = {};
  if (startDate) window.$gte = startDate;
  if (endDate) window.$lte = endDate;
  return window;
};

const getPlatformFeeForQuote = (quote, settings) => {
  if (Number(quote.platformFee) > 0) return Number(quote.platformFee);

  const platformPercent = Number(settings?.platformFeePercent || 0);
  const platformFlat = Number(settings?.platformFeeFlat || 0);
  const totalPrice = Number(quote.totalPrice || 0);

  return totalPrice * (platformPercent / 100) + platformFlat;
};

/* =====================================================
   GET STRIPE BALANCE
   - Show total pending & available
   - Gross / net after Stripe
   - Platform fee is NOT deducted yet (only for payout)
===================================================== */
exports.getStripeBalance = async (req, res) => {
  try {
    const balance = await loadStripeBalance("current");

    const pending = balance.pending.reduce((sum, item) => sum + item.amount, 0);
    const available = balance.available.reduce(
      (sum, item) => sum + item.amount,
      0
    );

    res.status(200).json({
      success: true,
      data: {
        pending: pending / 100,
        available: available / 100,
        currency: balance.available[0]?.currency || "usd",
      },
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_FETCH_STRIPE_BALANCE,
    });
  }
};

/* =====================================================
   GET STRIPE TRANSACTIONS WITH FILTER (today/week/month)
   - Show platform fee & net shipper receives
===================================================== */
exports.getStripeTransactions = async (req, res) => {
  const started = performance.now();
  try {
    const { range } = req.query; // today | week | month
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 100);
    const { startDate: customStartDate, endDate, hasCustomRange } =
      getDateBounds(req.query);

    const now = new Date();
    let startDate = customStartDate;

    if (!hasCustomRange && range === "today") {
      startDate = new Date(now.setHours(0, 0, 0, 0));
    } else if (!hasCustomRange && range === "week") {
      startDate = new Date();
      startDate.setDate(now.getDate() - 7);
    } else if (!hasCustomRange && range === "month") {
      startDate = new Date();
      startDate.setMonth(now.getMonth() - 1);
    }

    const stripeCreatedFilter = {};
    if (startDate) stripeCreatedFilter.gte = Math.floor(startDate.getTime() / 1000);
    if (hasCustomRange && endDate) {
      stripeCreatedFilter.lte = Math.floor(endDate.getTime() / 1000);
    }

    // Fetch raw Stripe transactions
    const stripeParams = {
      limit: Math.min(limit * page, 100),
      created: Object.keys(stripeCreatedFilter).length
        ? stripeCreatedFilter
        : undefined,
    };
    const [transactions, settings] = await Promise.all([
      loadStripeTransactions(JSON.stringify(stripeParams), stripeParams),
      loadPlatformSettings("current"),
    ]);
    const platformPercent = settings?.platformFeePercent || 0;
    const platformFlat = settings?.platformFeeFlat || 0;

    // Map transactions with platform fee & net for shipper
    const quoteIds = [...new Set(transactions.data
      .map((txn) => txn.metadata?.quoteId)
      .filter(Boolean))];
    const paidQuoteIds = quoteIds.length
      ? new Set((await ShipmentQuote.find({ _id: { $in: quoteIds }, paymentStatus: "paid" })
          .select("_id")
          .lean()).map((quote) => String(quote._id)))
      : new Set();

    const formatted = transactions.data.map((txn) => {
        let platformFee = 0;
        if (txn.metadata?.quoteId && paidQuoteIds.has(String(txn.metadata.quoteId))) {
          const netAfterStripe = txn.net;
          const platformFeePercentCents = Math.round(netAfterStripe * (platformPercent / 100));
          const platformFeeFlatCents = Math.round(platformFlat * 100);
          platformFee = (platformFeePercentCents + platformFeeFlatCents) / 100;
        }

        return {
          id: txn.id,
          amount: txn.amount / 100,
          fee: txn.fee / 100,
          net: txn.net / 100,
          currency: txn.currency,
          type: txn.type,
          status: txn.status,
          created: new Date(txn.created * 1000),
          platformFee,
          shipperReceives: txn.net / 100 - platformFee,
        };
      });

    const totalAmount = formatted.reduce((sum, t) => sum + t.amount, 0);
    const totalNet = formatted.reduce((sum, t) => sum + t.shipperReceives, 0);
    const paginated = formatted.slice((page - 1) * limit, page * limit);

    res.setHeader("Server-Timing", `stripe-transactions;dur=${(performance.now() - started).toFixed(1)}`);
    res.status(200).json({
      success: true,
      filter: hasCustomRange ? "custom" : range || "all",
      totalTransactions: formatted.length,
      totalAmount,
      totalNet,
      data: paginated,
      pagination: buildPaginationMeta({
        total: formatted.length,
        page,
        limit,
      }),
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_FETCH_STRIPE_TRANSACTIONS,
    });
  }
};



/* =====================================================
   GET STRIPE SUBSCRIPTION PRODUCT
===================================================== */

exports.getSubscriptionProduct = async (req, res) => {
  try {
    const { productId } = req.params;

    let products = [];

    if (productId) {
      try {
        const product = await stripe.products.retrieve(productId);
        products.push(product);
      } catch (err) {
        return res.status(404).json({
          success: false,
          message: "Stripe Product not found.",
        });
      }
    } else {
      const response = await stripe.products.list({
        active: true,
        limit: 100,
      });

      products = response.data;
    }

    const result = [];

    for (const product of products) {
      const prices = await stripe.prices.list({
        product: product.id,
        limit: 100,
      });

      const subscriptionPlans = prices.data
        .map((price) => ({
          priceId: price.id,
          amount: price.unit_amount / 100,
          currency: price.currency,

          type: price.type,

          interval: price.recurring?.interval || null,
          intervalCount: price.recurring?.interval_count || null,

          active: price.active,

          created: new Date(price.created * 1000),
        }))
        .sort((a, b) => {
          if (a.active !== b.active) return a.active ? -1 : 1;
          return b.created - a.created;
        });

      result.push({
        productId: product.id,
        productName: product.name,
        description: product.description,
        active: product.active,
        subscriptionPlans,
      });
    }

    return res.json({
      success: true,
      totalProducts: result.length,
      data: result,
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.createSubscriptionPrice = async (req, res) => {
  try {
    const {
      productId,
      amount,
      currency = "usd",
      interval,
      intervalCount = 1,
      type = "recurring",
    } = req.body;

    if (!productId || !amount) {
      return res.status(400).json({
        success: false,
        message: "Product ID and Amount are required.",
      });
    }

    const product = await stripe.products.retrieve(productId);

    if (!product.active) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    let payload = {
      product: productId,
      currency,
      unit_amount: Number(amount) * 100,
    };

    if (type === "recurring") {
      if (!interval) {
        return res.status(400).json({
          success: false,
          message: "Interval is required.",
        });
      }

      payload.recurring = {
        interval,
        interval_count: Math.max(Number(intervalCount) || 1, 1),
      };
    }

    const price = await stripe.prices.create(payload);

    return res.json({
      success: true,
      message: "Price created successfully.",
      data: price,
    });
  } catch (err) {
    

    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

exports.updateSubscriptionPrice = async (req, res) => {
  try {
    const { priceId } = req.params;
    const { amount, active } = req.body;

    if (!priceId) {
      return res.status(400).json({
        success: false,
        message: "Price ID is required.",
      });
    }

    const oldPrice = await stripe.prices.retrieve(priceId, {
      expand: ["product"],
    });

    const hasAmountChange =
      amount !== undefined &&
      amount !== null &&
      amount !== "" &&
      normalizeAmountToCents(amount) !== oldPrice.unit_amount;

    if (!hasAmountChange) {
      const updatedPrice = await stripe.prices.update(priceId, {
        active: active === undefined ? oldPrice.active : Boolean(active),
      });

      return res.json({
        success: true,
        message: "Price status updated successfully.",
        data: {
          priceId: updatedPrice.id,
          active: updatedPrice.active,
        },
      });
    }

    let payload = {
      unit_amount: normalizeAmountToCents(amount),
      currency: oldPrice.currency,
      product: oldPrice.product.id,
    };

    if (oldPrice.type === "recurring") {
      payload.recurring = {
        interval: oldPrice.recurring.interval,
        interval_count: oldPrice.recurring.interval_count || 1,
      };
    }

    const newPrice = await stripe.prices.create(payload);

    await stripe.prices.update(priceId, {
      active: false,
    });

    return res.json({
      success: true,
      message: "Price updated successfully.",
      data: {
        oldPriceId: oldPrice.id,
        newPriceId: newPrice.id,
        amount: newPrice.unit_amount / 100,
        currency: newPrice.currency,
        type: newPrice.type,
        interval: newPrice.recurring?.interval || null,
        intervalCount: newPrice.recurring?.interval_count || null,
        active: newPrice.active,
      },
    });
  } catch (err) {
    

    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

exports.deactivateSubscriptionPrice = async (req, res) => {
  try {
    const { priceId } = req.params;

    if (!priceId) {
      return res.status(400).json({
        success: false,
        message: "Price ID is required.",
      });
    }

    const price = await stripe.prices.update(priceId, {
      active: false,
    });

    return res.json({
      success: true,
      message: "Price deactivated successfully.",
      data: {
        priceId: price.id,
        active: price.active,
      },
    });
  } catch (err) {
    

    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};
/* =====================================================
   GET FUNDS AVAILABLE FOR PLATFORM BANK TRANSFER
   - Stripe available/pending balance is the source of truth
   - App ledger explains how much of that is platform income
===================================================== */
exports.getTransferAvailability = async (req, res) => {
  const started = performance.now();
  try {
    const { startDate, endDate, hasCustomRange } = getDateBounds(req.query);
    const ledgerDateWindow = hasCustomRange
      ? buildMongoDateWindow(startDate, endDate)
      : null;
    const [balance, settings] = await Promise.all([
      loadStripeBalance("current"),
      loadPlatformSettings("current"),
    ]);
    const availableCents = sumStripeBalance(balance.available);
    const pendingCents = sumStripeBalance(balance.pending);
    const currency =
      balance.available[0]?.currency || balance.pending[0]?.currency || "usd";

    const platformPercent = Number(settings?.platformFeePercent || 0);
    const platformFlat = Number(settings?.platformFeeFlat || 0);
    const platformFeeExpression = {
      $cond: [
        { $gt: [{ $ifNull: ["$platformFee", 0] }, 0] },
        { $ifNull: ["$platformFee", 0] },
        {
          $add: [
            { $multiply: [{ $ifNull: ["$totalPrice", 0] }, platformPercent / 100] },
            platformFlat,
          ],
        },
      ],
    };
    const completedQuoteMatch = {
      paymentStatus: "paid",
      tripStatus: "completed",
      payoutStatus: "transferred",
      ...(ledgerDateWindow
        ? { $or: [
            { paymentReleasedAt: ledgerDateWindow },
            { paidAt: ledgerDateWindow },
            { updatedAt: ledgerDateWindow },
          ] }
        : {}),
    };
    const pendingQuoteMatch = {
      paymentStatus: "paid",
      tripStatus: "completed",
      payoutStatus: { $ne: "transferred" },
      ...(ledgerDateWindow ? { updatedAt: ledgerDateWindow } : {}),
    };
    const subscriptionPipeline = [
      { $match: { status: "active", amount: { $gt: 0 } } },
      { $project: {
        amount: 1,
        ledgerDate: { $ifNull: ["$lastPaymentDate", { $ifNull: ["$currentPeriodStart", { $ifNull: ["$createdAt", "$updatedAt"] }] }] },
      } },
      ...(ledgerDateWindow ? [{ $match: { ledgerDate: ledgerDateWindow } }] : []),
      { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ];

    const completedPipeline = [
        { $match: completedQuoteMatch },
        { $group: { _id: null, platformFees: { $sum: platformFeeExpression }, count: { $sum: 1 } } },
    ];
    const pendingPipeline = [
        { $match: pendingQuoteMatch },
        { $group: {
          _id: null,
          pendingTransfers: { $sum: { $max: [{ $subtract: [{ $ifNull: ["$totalPrice", 0] }, platformFeeExpression] }, 0] } },
          count: { $sum: 1 },
        } },
    ];
    const [completedStats, pendingStats, subscriptionStats, recentCompletedQuotes] = await Promise.all([
      loadTransferQuoteAggregate(JSON.stringify(completedPipeline), completedPipeline),
      loadTransferQuoteAggregate(JSON.stringify(pendingPipeline), pendingPipeline),
      loadTransferSubscriptionAggregate(JSON.stringify(subscriptionPipeline), subscriptionPipeline),
      loadRecentTransferredQuotes(JSON.stringify(completedQuoteMatch), completedQuoteMatch),
    ]);

    const shipmentPlatformFees = completedStats[0]?.platformFees || 0;
    const completedPaidQuoteCount = completedStats[0]?.count || 0;
    const pendingShipperTransfers = pendingStats[0]?.pendingTransfers || 0;
    const pendingTransferCount = pendingStats[0]?.count || 0;
    const subscriptionFees = subscriptionStats[0]?.total || 0;
    const paidSubscriptionCount = subscriptionStats[0]?.count || 0;

    const appLedgerPlatformFunds = shipmentPlatformFees + subscriptionFees;
    const stripeAvailable = centsToMoney(availableCents);
    const stripePending = centsToMoney(pendingCents);
    const recommendedTransferToClientBank = Math.max(
      Math.min(stripeAvailable, appLedgerPlatformFunds),
      0
    );

    const recentCompletedShipmentFees = recentCompletedQuotes.map((quote) => ({
        quoteId: quote._id,
        shipper: quote.shipper,
        shipment: quote.shipment,
        totalPrice: Number(quote.totalPrice || 0),
        platformFee: getPlatformFeeForQuote(quote, settings),
        currency: quote.currency || currency,
        paidAt: quote.paidAt || quote.paymentReleasedAt || quote.updatedAt,
        paymentReleasedAt: quote.paymentReleasedAt,
        stripePaymentIntentId: quote.stripePaymentIntentId,
        stripeTransferId: quote.stripeTransferId,
      }));

    res.setHeader("Server-Timing", `transfer-availability;dur=${(performance.now() - started).toFixed(1)}`);
    return res.status(200).json({
      success: true,
      data: {
        currency,
        stripe: {
          available: stripeAvailable,
          pending: stripePending,
        },
        ledger: {
          subscriptionFees,
          shipmentPlatformFees,
          appLedgerPlatformFunds,
          pendingShipperTransfers,
        completedPaidTransferredShipments: completedPaidQuoteCount,
        completedPaidPendingTransferShipments: pendingTransferCount,
        paidSubscriptions: paidSubscriptionCount,
        },
        recommendedTransferToClientBank,
        recentCompletedShipmentFees,
        note:
          "Use Stripe available balance as the live limit. The app ledger explains expected platform-owned funds from subscriptions and completed paid shipments after shipper transfers.",
      },
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transfer availability report",
    });
  }
};
