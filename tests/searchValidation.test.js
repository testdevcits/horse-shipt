const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const search = require("../utils/searchValidation");
const { buildNotificationFilter } = require("../utils/adminNotificationFilters");

test("search accepts omitted/blank values, Unicode names, email and exactly 200 characters", () => {
  assert.equal(search.normalizeSearch(), "");
  assert.equal(search.normalizeSearch("   "), "");
  assert.equal(search.normalizeSearch("  José सिंह  "), "José सिंह");
  assert.equal(search.normalizeSearch("horse+owner@example.com"), "horse+owner@example.com");
  assert.equal(search.normalizeSearch("a".repeat(200)).length, 200);
});
test("rejects non-strings, repeated parameters, oversize input and control characters", () => {
  for (const value of [null, {}, { $ne: "" }, [], ["one", "two"], 1, true, "a".repeat(201), "a\u0000b", "a\nb"]) {
    assert.throws(() => search.normalizeSearch(value), (error) => error.status === 400 && Boolean(error.errors.search));
  }
});
test("regex metacharacters are literal while ordinary special characters remain searchable", () => {
  for (const value of ["[horse]", "(a+)+$", "horse.*", "a|b", "a\\b", "horse+owner@example.com"]) {
    const regex = new RegExp(`^${search.searchPattern(value)}$`, "i");
    assert.equal(regex.test(value), true);
    assert.equal(regex.test("unrelated"), false);
  }
});
test("notification socket and REST filters enforce the same search/customer/type limits", () => {
  for (const field of ["search", "customer", "event", "type"]) {
    assert.throws(() => buildNotificationFilter({ [field]: {} }), { status: 400 });
    assert.throws(() => buildNotificationFilter({ [field]: "x".repeat(201) }), { status: 400 });
  }
  const query = buildNotificationFilter({ search: "a.*b" });
  assert.equal(query.$and[0].$or[0].title.test("a.*b"), true);
  assert.equal(query.$and[0].$or[0].title.test("axxb"), false);
});
test("customer search returns 400 before database work and passes escaped text to MongoDB", async () => {
  let queries = 0, filter;
  const chain = {};
  for (const name of ["select", "sort", "skip", "limit"]) chain[name] = () => chain;
  const model = { find: (query) => { queries++; filter = query; return chain; }, countDocuments: async () => 0 };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../controllers/admin/admin.customerController"), "utf8"), {
    module, exports: module.exports,
    require: (key) => {
      if (key.endsWith("searchValidation")) return search;
      if (key.endsWith("adminQuery")) return {
        buildPagination: () => ({ page: 1, limit: 10, skip: 0 }),
        sendPaginated: (res) => res.status(200).json({ success: true }),
      };
      if (key.endsWith("api.response")) return { apiResponse: {} };
      return model;
    },
  });
  const request = async (value) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await module.exports.getAllCustomers({ query: { search: value } }, res);
    return res;
  };
  assert.equal((await request({ $regex: ".*" })).statusCode, 400);
  assert.equal(queries, 0);
  assert.equal((await request("x".repeat(201))).statusCode, 400);
  assert.equal(queries, 0);
  assert.equal((await request("  owner+test@example.com  ")).statusCode, 200);
  assert.equal(filter.$or[0].name.$regex, "owner\\+test@example\\.com");
});
