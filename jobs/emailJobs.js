const { createHash, randomUUID } = require("crypto");
const { encryptPayload } = require("./payload");
const { getQueue, getConnection } = require("./queues");
const hash = (value) => createHash("sha256").update(value).digest("hex");

const enqueueEmail = async (mail, { profile = "email", category = "email", expiresAt,
  idempotencyKey, latestKey } = {}) => {
  if (!mail?.to || !mail.subject) throw new Error("Email recipient and subject are required");
  if (!["email", "smtp"].includes(profile)) throw new Error("Unknown email profile");
  const kind = category === "otp" ? "otp" : "email";
  const deadline = kind === "otp" ? Number(expiresAt || Date.now() + 5 * 60 * 1000) : null;
  if (deadline !== null && (!Number.isFinite(deadline) || deadline <= Date.now())) throw new Error("Email has expired");
  const jobId = idempotencyKey ? hash(String(idempotencyKey)) : randomUUID();
  const supersedesKey = kind === "otp" ? `horse-jobs:latest:${hash(latestKey || `${JSON.stringify(mail.to)}:${mail.subject}`)}` : null;
  const envelope = encryptPayload({ mail, profile, expiresAt: deadline, latestKey: supersedesKey });
  const queue = await getQueue(kind);
  if (supersedesKey) {
    const client = await getConnection();
    await client.set(supersedesKey, jobId, "PX", Math.max(1, deadline - Date.now()));
  }
  const job = await queue.add("send-email", { envelope }, {
    jobId, attempts: kind === "otp" ? 3 : 5,
    backoff: { type: "exponential", delay: kind === "otp" ? 1000 : 5000 },
    removeOnComplete: { age: kind === "otp" ? 600 : 86400, count: 10000 },
    removeOnFail: kind === "otp" ? true : { age: 7 * 86400, count: 1000 },
  });
  return { queued: true, jobId: job.id, accepted: [], pending: Array.isArray(mail.to) ? mail.to : [mail.to] };
};
const enqueueTrialReminders = async () => {
  const queue = await getQueue("tasks");
  // Concurrent cron invocations share one scan; per-subscription locks remain authoritative.
  const job = await queue.add("trial-reminders", {}, {
    jobId: `trial-reminders-${Math.floor(Date.now() / 3600000)}`,
    attempts: 3, backoff: { type: "exponential", delay: 10000 },
    removeOnComplete: { age: 86400, count: 100 }, removeOnFail: { age: 7 * 86400, count: 100 },
  });
  return { queued: true, jobId: job.id };
};
module.exports = { enqueueEmail, enqueueTrialReminders };
