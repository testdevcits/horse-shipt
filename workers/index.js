// Run separately from the HTTP server. Never start this inside a Vercel Function.
require("dotenv").config();
process.env.BACKGROUND_WORKER = "true";
const { Worker, Queue } = require("bullmq");
const IORedis = require("ioredis");
const nodemailer = require("nodemailer");
const { names, redisUrl, payloadKey, boundedNumber } = require("../jobs/config");
const { createEmailProcessor } = require("../jobs/emailProcessor");

async function startWorkers() {
  payloadKey();
  const connection = new IORedis(redisUrl(), { maxRetriesPerRequest: null, connectTimeout: 5000 });
  connection.on("error", (error) => console.error("[worker] Redis connection error", { code: error.code || "REDIS_ERROR" }));
  const processor = createEmailProcessor({ redis: connection, createTransport: nodemailer.createTransport });
  const workers = [
    new Worker(names.otp, processor, { connection, concurrency: boundedNumber(process.env.OTP_WORKER_CONCURRENCY, 2, 10) }),
    new Worker(names.email, processor, { connection, concurrency: boundedNumber(process.env.EMAIL_WORKER_CONCURRENCY, 3, 20),
      limiter: { max: boundedNumber(process.env.EMAIL_RATE_LIMIT, 30, 1000), duration: 60000 } }),
    new Worker(names.tasks, async (job) => {
      if (job.name !== "trial-reminders") throw new Error("Unsupported background task");
      await require("../config/db")();
      await require("../utils/trialReminderService").runTrialReminders();
      return { completed: true };
    }, { connection, concurrency: 1 }),
  ];
  for (const worker of workers) {
    worker.on("error", (error) => console.error("[worker] Processing error", { queue: worker.name, code: error.code || error.name }));
    worker.on("failed", (job) => console.error("[worker] Job attempt failed", { queue: worker.name, id: job?.id, attemptsMade: job?.attemptsMade }));
  }
  await Promise.all(workers.map((worker) => worker.waitUntilReady()));
  const schedule = new Queue(names.tasks, { connection });
  await schedule.upsertJobScheduler("hourly-trial-reminders", { every: 3600000 }, {
    name: "trial-reminders", data: {}, opts: { attempts: 3, backoff: { type: "exponential", delay: 10000 },
      removeOnComplete: { age: 86400, count: 100 }, removeOnFail: { age: 604800, count: 100 } },
  });
  console.log("[worker] OTP, email and background workers ready");
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    await Promise.all(workers.map((worker) => worker.close()));
    processor.close(); await schedule.close(); await connection.quit();
    await require("mongoose").disconnect();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop().then(() => process.exit(0)).catch(() => process.exit(1)));
  return { stop };
}
if (require.main === module) startWorkers().catch((error) => {
  console.error("[worker] Startup failed", { code: error.code || error.name }); process.exit(1);
});
module.exports = { startWorkers };
