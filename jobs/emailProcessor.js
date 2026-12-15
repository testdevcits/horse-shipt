const { UnrecoverableError } = require("bullmq");
const { createHash } = require("crypto");
const { decryptPayload } = require("./payload");

const createEmailProcessor = ({ redis, createTransport, now = Date.now }) => {
  const transports = new Map();
  const processEmail = async (job) => {
    let payload;
    try { payload = decryptPayload(job.data.envelope); }
    catch { throw new UnrecoverableError("Invalid encrypted email payload"); }
    const { mail, profile, expiresAt, latestKey } = payload;
    if (expiresAt && expiresAt <= now()) return { skipped: "expired" };
    if (latestKey && await redis.get(latestKey) !== job.id) return { skipped: "superseded" };
    const receiptKey = `horse-jobs:sent:${createHash("sha256").update(`${job.queueName}:${job.id}`).digest("hex")}`;
    if (await redis.get(receiptKey)) return { skipped: "already-accepted" };
    if (!transports.has(profile)) {
      const prefix = profile === "smtp" ? "SMTP" : "EMAIL";
      const port = Number(process.env[`${prefix}_PORT`]) || (prefix === "SMTP" ? 587 : 465);
      transports.set(profile, createTransport({
        host: process.env[`${prefix}_HOST`], port,
        secure: port === 465 || (prefix === "SMTP" && process.env.SMTP_SECURE === "true"),
        auth: { user: process.env[`${prefix}_USER`], pass: process.env[`${prefix}_PASS`] },
        pool: true, maxConnections: 3, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
      }));
    }
    let result;
    try {
      result = await transports.get(profile).sendMail({ ...mail, messageId: mail.messageId || `<${job.id}@jobs.horseshipt.com>`,
        disableFileAccess: true, disableUrlAccess: true });
    } catch (error) {
      // Do not put recipients, OTPs, HTML or SMTP credentials into failed-job logs.
      throw new Error(`SMTP delivery failed (${String(error.code || "SMTP_ERROR").replace(/[^A-Z0-9_]/gi, "").slice(0, 40)})`);
    }
    if (result.rejected?.length) throw new UnrecoverableError("SMTP rejected one or more recipients");
    if (!result.accepted?.length) throw new Error("SMTP did not accept the message");
    await redis.set(receiptKey, "1", "EX", 7 * 86400);
    return { accepted: result.accepted.length };
  };
  processEmail.close = () => { for (const transport of transports.values()) transport.close?.(); };
  return processEmail;
};
module.exports = { createEmailProcessor };
