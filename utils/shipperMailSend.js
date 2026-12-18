const { chatLog } = require("./chatDiagnostics");
const nodemailer = require("nodemailer");
const Shipper = require("../models/shipper/shipperModel");
const { baseTemplate, escapeHtml } = require("./mailTemplates/baseTemplate");
const { getFrontendUrl } = require("./frontendUrl");

/**
 * Send email to a shipper by ID
 * @param {ObjectId} shipperId - Shipper's MongoDB ID
 * @param {String} subject - Email subject
 * @param {String} text - Email body text
 */
const sendShipperEmail = async (shipperId, subject, text, options = {}) => {
  try {
    chatLog("notification.channel.start", { role: "shipper", userId: shipperId, channel: "email" });
    const shipper = await Shipper.findById(shipperId);
    if (!shipper || !shipper.email) {
      
      chatLog("notification.channel.skipped", { role: "shipper", userId: shipperId, channel: "email", reason: "missing_recipient" });
      return;
    }

    // Use the same email transport configuration as OTP and other application emails.
    const port = Number(process.env.EMAIL_PORT) || 465;
    const transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST,
      port,
      secure: port === 465,
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
      },
    });

    // Send mail
    await transporter.sendMail({
      from: process.env.EMAIL_FROM || `"HorseShipt" <${process.env.EMAIL_USER}>`,
      to: shipper.email,
      subject,
      text,
      html: baseTemplate({
        title: subject || "Horse Shipt Notification",
        preheader: text,
        body: `<p>${escapeHtml(text).replace(/\n/g, "<br/>")}</p>`,
        buttonText: options.buttonText || "Open Horse Shipt",
        buttonUrl: options.buttonUrl || getFrontendUrl(),
      }),
    });
    chatLog("notification.channel.sent", { role: "shipper", userId: shipperId, channel: "email" });
  } catch (error) {
    chatLog("notification.channel.failed", { role: "shipper", userId: shipperId, channel: "email", errorCode: error.code, status: error.status });
    
  }
};

module.exports = { sendShipperEmail };
