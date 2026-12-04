const nodemailer = require("nodemailer");
const Shipper = require("../models/shipper/shipperModel");
const { getFrontendUrl, buildFrontendUrl } = require("./frontendUrl");
const {
  baseTemplate,
  detailTable,
  escapeHtml,
} = require("./mailTemplates/baseTemplate");

const sendSubscriptionEmail = async ({
  shipperId,
  planName,
  amount,
  trialEnd,
}) => {
  try {
    const shipper = await Shipper.findById(shipperId);

    if (!shipper || !shipper.email) return;

    // ============================
    // GMAIL SMTP CONFIG (FIXED)
    // ============================
    const transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST, // smtp.gmail.com
      port: Number(process.env.EMAIL_PORT), // 465
      secure: true, // IMPORTANT for 465
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
      },
    });

    const html = baseTemplate({
      title: "Subscription Activated",
      preheader: "Your HorseShipt subscription is now active.",
      buttonText: "Go to Dashboard",
      buttonUrl: getFrontendUrl(),
      body: `
        <p style="margin:0 0 10px;">Hello <strong>${escapeHtml(
          shipper.name || "Shipper"
        )}</strong>,</p>
        <p style="margin:0;">Your subscription is now active on HorseShipt.</p>
        ${detailTable([
          { label: "Plan", value: escapeHtml(planName || "N/A") },
          { label: "Amount", value: `$${escapeHtml(amount ?? "0")}` },
          trialEnd
            ? {
                label: "Trial Ends",
                value: escapeHtml(new Date(trialEnd).toDateString()),
              }
            : null,
        ])}
      `,
      note: "Thanks for keeping your HorseShipt account active.",
    });

    await transporter.sendMail({
      from: process.env.EMAIL_FROM,
      to: shipper.email,
      subject: "Subscription Activated - Horse Shipt",
      html,
    });
  } catch (error) {
    console.error("Email error:", error.message);
  }
};

module.exports = { sendSubscriptionEmail };

// Throws on failure so the reminder worker can retry on its next run.
const sendTrialReminderEmail = async ({ shipperId, daysLeft, amount, currency,
  billingDate, interval = 'month' }) => {
  if (!Number.isInteger(daysLeft) || daysLeft <= 0 ||
      !Number.isSafeInteger(amount) || amount < 0 ||
      typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency) ||
      !(billingDate instanceof Date) || !Number.isFinite(billingDate.getTime())) {
    throw new Error('Invalid trial reminder billing data');
  }
  const shipper = await Shipper.findById(shipperId);
  if (!shipper?.email) throw new Error('Shipper email is missing');
  const fee = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: currency.toUpperCase(),
  }).format(amount / (['jpy', 'krw', 'vnd', 'clp', 'bif', 'djf', 'gnf', 'kmf',
    'mga', 'pyg', 'rwf', 'ugx', 'vuv', 'xaf', 'xof', 'xpf'].includes(currency.toLowerCase()) ? 1 : 100));
  const date = billingDate.toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
  const period = interval === 'month' ? "first month's" :
    interval === 'year' ? "first year's" : "first billing period's";
  const text = `Thanks for trying out HorseShipt. Your trial has ${daysLeft} days left. ` +
    `If you wish to keep your account, there's nothing to do. You will be automatically charged your ${period} fee of ${fee} on ${date} (UTC), unless you cancel before then. ` +
    'If you no longer wish to keep your account, remember to log in, visit the Settings page, click Subscription and choose Cancel Plan.';
  const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST, port: Number(process.env.EMAIL_PORT),
    secure: Number(process.env.EMAIL_PORT) === 465,
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
  });
  await transporter.sendMail({ from: process.env.EMAIL_FROM, to: shipper.email,
    subject: `Your HorseShipt trial has ${daysLeft} days left`, text,
    html: baseTemplate({ title: 'Your trial is almost up',
      preheader: `Your trial has ${daysLeft} days left.`,
      body: `<p>Hello ${escapeHtml(shipper.name || 'Shipper')},</p>
        ${detailTable([
          { label: 'Trial remaining', value: escapeHtml(`${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`) },
          { label: 'First payment', value: escapeHtml(fee) },
          { label: 'Charge date (UTC)', value: escapeHtml(date) },
        ])}
        <p>${escapeHtml(text)}</p>`, buttonText: 'Manage Subscription',
      buttonUrl: buildFrontendUrl('/shipper/settings?tab=billing') }),
  });
};
module.exports.sendTrialReminderEmail = sendTrialReminderEmail;
