const queueEnabled = () => {
  const mode = process.env.EMAIL_DELIVERY_MODE || "inline";
  if (!["inline", "queue"].includes(mode)) throw new Error("EMAIL_DELIVERY_MODE must be inline or queue");
  return mode === "queue" && process.env.BACKGROUND_WORKER !== "true";
};
const names = { otp: "horse-email-otp", email: "horse-email", tasks: "horse-background" };
const redisUrl = () => {
  if (!process.env.JOBS_REDIS_URL) throw new Error("JOBS_REDIS_URL is required for background jobs");
  return process.env.JOBS_REDIS_URL;
};
const payloadKey = () => {
  const key = Buffer.from(process.env.JOBS_PAYLOAD_KEY || "", "base64");
  if (key.length !== 32) throw new Error("JOBS_PAYLOAD_KEY must be a base64-encoded 32-byte key");
  return key;
};
const boundedNumber = (value, fallback, max = 100) => Math.min(max, Math.max(1, Number.parseInt(value, 10) || fallback));
module.exports = { queueEnabled, names, redisUrl, payloadKey, boundedNumber };
