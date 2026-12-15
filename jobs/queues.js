const { Queue } = require("bullmq");
const IORedis = require("ioredis");
const { names, redisUrl } = require("./config");
let connectionPromise;
let connection;
const queues = new Map();
const safeError = (error) => console.error("[jobs] Redis unavailable", { code: error.code || "REDIS_ERROR" });
const getConnection = () => {
  if (!connectionPromise || connection?.status === "end") {
    connection = new IORedis(redisUrl(), { lazyConnect: true, enableOfflineQueue: false,
      maxRetriesPerRequest: 1, connectTimeout: 3000, retryStrategy: () => null });
    connection.on("error", safeError);
    connectionPromise = connection.connect().then(() => connection).catch((error) => {
      connection.disconnect(); connectionPromise = null; throw error;
    });
  }
  return connectionPromise;
};
const getQueue = async (kind) => {
  if (!names[kind]) throw new Error("Unknown job queue");
  const client = await getConnection();
  // Recreate producers after a failed connection instead of reusing a closed client.
  const existing = queues.get(kind);
  if (existing?.client === client) return existing.queue;
  if (existing) await existing.queue.close();
  const queue = new Queue(names[kind], { connection: client });
  queue.on("error", safeError);
  queues.set(kind, { client, queue });
  await queue.waitUntilReady();
  return queue;
};
const closeQueues = async () => {
  await Promise.all([...queues.values()].map(({ queue }) => queue.close()));
  queues.clear();
  connection?.disconnect(); connectionPromise = null;
};
module.exports = { getQueue, getConnection, closeQueues };
