const nodemailer = require("nodemailer");
const { randomUUID } = require("crypto");
const { baseTemplate, escapeHtml } = require("./mailTemplates/baseTemplate");
const { queueEnabled } = require("../jobs/config");
const { enqueueEmail } = require("../jobs/emailJobs");

// -------------------- TRANSPORTER (USE WORKING SMTP CONFIG) --------------------
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST,
  port: Number(process.env.EMAIL_PORT) || 465,
  secure: Number(process.env.EMAIL_PORT) === 465,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

// -------------------- DEBUG --------------------

// -------------------- VERIFY CONNECTION --------------------
if (!queueEnabled()) transporter.verify((error) => {
  if (error) {
    
  } else {
  }
});

// -------------------- SEND OTP MAIL --------------------
exports.sendOtpMail = async (email, otp) => {
  // Temporary signup mail diagnostics. Never log the OTP, password or HTML.
  const traceId = randomUUID();
  const startedAt = Date.now();
  const maskedEmail = String(email).replace(/^([^@])[^@]*@/, "$1***@");
  
  try {
    const normalizedOtp = String(otp).trim().replace(/\s+/g, "");
    const mail = {
      from:
        process.env.EMAIL_FROM || `"HorseShipt" <${process.env.EMAIL_USER}>`,
      to: email,
      subject: "Verify your HorseShipt email",
      html: baseTemplate({
        title: "HorseShipt Email Verification",
        preheader: "Use this one-time code to finish creating your account.",
        body: `
          <p style="margin:0 0 12px;">Use this one-time code to finish creating your account.</p>
          <div style="display:inline-block;margin:16px 0 8px;padding:14px 20px;background:#fff8ea;border:1px dashed #BF9B53;color:#BF9B53;font-size:34px;line-height:1;font-weight:800;">${escapeHtml(normalizedOtp)}</div>
          <p style="margin:8px 0 0;font-size:13px;color:#6b7280;">This OTP is valid for 5 minutes.</p>
        `,
        note: "If you did not request this, you can safely ignore this email.",
      }),
    };
    if (queueEnabled()) return await enqueueEmail(mail, { category: "otp", expiresAt: Date.now() + 5 * 60 * 1000, latestKey: `signup:${String(email).toLowerCase()}` });
    const result = await transporter.sendMail(mail);
    
  } catch (error) {
    
    throw error;
  }
};

// -------------------- SEND PASSWORD RESET OTP MAIL --------------------
exports.sendPasswordResetOtpMail = async (email, otp) => {
  try {
    const normalizedOtp = String(otp).trim().replace(/\s+/g, "");
    const mail = {
      from:
        process.env.EMAIL_FROM || `"HorseShipt" <${process.env.EMAIL_USER}>`,
      to: email,
      subject: "HorseShipt password reset OTP",
      html: baseTemplate({
        title: "HorseShipt Password Reset",
        preheader: "Use this one-time code to reset your password.",
        body: `
          <p style="margin:0 0 12px;">Use this one-time code to reset your password.</p>
          <div style="display:inline-block;margin:16px 0 8px;padding:14px 20px;background:#fff8ea;border:1px dashed #BF9B53;color:#BF9B53;font-size:34px;line-height:1;font-weight:800;">${escapeHtml(normalizedOtp)}</div>
          <p style="margin:8px 0 0;font-size:13px;color:#6b7280;">This OTP is valid for 5 minutes.</p>
        `,
        note: "If you did not request this, you can safely ignore this email.",
      }),
    };
    if (queueEnabled()) return await enqueueEmail(mail, { category: "otp", expiresAt: Date.now() + 5 * 60 * 1000, latestKey: `password-reset:${String(email).toLowerCase()}` });
    await transporter.sendMail(mail);
  } catch (error) {
    
    throw error;
  }
};
