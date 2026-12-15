const test = require("node:test");
const assert = require("node:assert/strict");
const publicResponseCache = require("../middleware/common/publicResponseCache");

const response = () => ({
  statusCode: 200,
  headers: { Pragma: "no-cache", Expires: "0", "Surrogate-Control": "no-store", "Cache-Control": "no-store" },
  removeHeader(key) { delete this.headers[key]; },
  setHeader(key, value) { this.headers[key] = value; },
  status(value) { this.statusCode = value; return this; },
  json(body) { this.body = body; return this; },
});

test("serves public JSON without another database handler and expires after TTL", () => {
  let time = 0;
  let calls = 0;
  const cache = publicResponseCache({ ttlSeconds: 60, now: () => time });
  const request = () => {
    const res = response();
    cache({}, res, () => { calls++; res.json({ success: true, data: { users: calls } }); });
    return res;
  };
  const first = request();
  assert.equal(first.headers.Pragma, undefined);
  assert.equal(first.headers["Surrogate-Control"], undefined);
  assert.equal(first.headers["Cache-Control"], "public, max-age=0, s-maxage=60");
  time = 10000;
  const second = request();
  assert.equal(calls, 1);
  assert.equal(second.body.data.users, 1);
  assert.equal(second.headers["Cache-Control"], "public, max-age=0, s-maxage=50");
  time = 60000;
  assert.equal(request().body.data.users, 2);
});

test("does not cache errors or replace their no-store headers", () => {
  const cache = publicResponseCache();
  const failed = response();
  cache({}, failed, () => failed.status(500).json({ success: false }));
  assert.equal(failed.headers["Cache-Control"], "no-store");
  let called = false;
  cache({}, response(), () => { called = true; });
  assert.equal(called, true);
});

test("keeps separate route caches isolated", () => {
  const stats = publicResponseCache();
  const social = publicResponseCache();
  const res = response();
  stats({}, res, () => res.json({ success: true, data: { users: 2 } }));
  let called = false;
  social({}, response(), () => { called = true; });
  assert.equal(called, true);
});

test("clears a cached legal document after an admin mutation", () => {
  const cache = publicResponseCache();
  const first = response();
  cache({}, first, () => first.json({ success: true, data: "old content" }));
  cache.clear();
  const next = response();
  let called = false;
  cache({}, next, () => {
    called = true;
    next.json({ success: true, data: "updated content" });
  });
  assert.equal(called, true);
  assert.equal(next.body.data, "updated content");
});
