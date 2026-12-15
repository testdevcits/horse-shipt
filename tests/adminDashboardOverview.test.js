const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const memoizeAsync = require("../utils/memoizeAsync");

test("overview aggregates totals without loading all paid quotes and coalesces duplicate reads per admin", async () => {
  const now = new Date();
  const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  let queries = 0;
  const chain = (value) => {
    const query = {};
    for (const method of ["select", "populate", "sort", "limit"]) query[method] = () => query;
    query.lean = async () => value;
    return query;
  };
  const count = (value) => async () => { queries++; return value; };
  const aggregate = (rows) => async () => { queries++; return rows; };
  const models = {
    customerModel: { aggregate: aggregate([{ _id: period, count: 3 }]) },
    shipperModel: { aggregate: aggregate([{ _id: period, count: 2 }]) },
    CustomerShipment: {
      aggregate: aggregate([
        { _id: { period, status: "assigned" }, count: 2 },
        { _id: { period, status: "pending" }, count: 3 },
        { _id: { period, status: "delivered" }, count: 4 },
        { _id: { period, status: "cancelled" }, count: 1 },
      ]), find: () => { queries++; return chain([]); },
    },
    ShipmentQuote: {
      aggregate: aggregate([{ _id: period, payments: 1200, platformEarnings: 120, count: 3 }]),
      countDocuments: count(2),
      find: () => { queries++; return chain([]); },
    },
    PendingSignup: { countDocuments: count(1), find: () => { queries++; return chain([]); } },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../controllers/admin/admin.dashboardController"), "utf8"), {
    module, exports: module.exports, performance, Date, Map,
    require: (key) => {
      if (key.includes("memoizeAsync")) return memoizeAsync;
      if (key.includes("api.response")) return { apiResponse: {} };
      return models[key.split("/").pop()];
    },
  });
  const request = async (id, range = "month") => {
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, status() { return this; }, json(data) { this.body = data; return this; } };
    await module.exports.getDashboardOverview({ admin: { id, role: "super-admin" }, query: { range } }, res);
    assert.equal(res.body.success, true);
    return res;
  };
  const [first] = await Promise.all([request("admin1"), request("admin1")]);
  assert.equal(queries, 9);
  assert.equal(first.body.data.totals.customers, 3);
  assert.equal(first.body.data.totals.shipments, 10);
  assert.equal(first.body.data.totals.activeShipments, 2);
  assert.equal(first.body.data.totals.totalPayments, 1200);
  assert.equal(first.body.data.totals.platformEarnings, 120);
  assert.equal(first.body.data.totals.paidTransactions, 3);
  assert.match(first.headers["Server-Timing"], /dashboard;dur=/);
  await request("admin2"); assert.equal(queries, 18);
  await request("admin1", "week"); assert.equal(queries, 27);
});

test("memoized reads expire, bound their keys and do not cache failures", async () => {
  let calls = 0;
  const load = memoizeAsync(async () => { calls++; if (calls === 1) throw new Error("DB unavailable"); return calls; }, { ttlMs: 10, maxEntries: 1 });
  await assert.rejects(load("first"));
  assert.equal(await load("first"), 2);
  assert.equal(await load("first"), 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await load("first"), 3);
  await load("other");
  assert.equal(await load("first"), 5);
});
