const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const caches = require("../utils/legalResponseCache");

for (const [name, modelName, cacheName] of [
  ["privacyPolicy", "PrivacyPolicy", "privacyPolicyCache"],
  ["termsCondition", "TermsCondition", "termsConditionCache"],
]) {
  test(`${name}: public reads reuse cache, preserve HTML and refresh after admin create`, async () => {
    caches[cacheName].clear();
    let reads = 0;
    let documents = [{ _id: "1", title: "Legal", content: "<h2>Full content</h2>", isActive: true }];
    const model = {
      find(filter) {
        assert.equal(filter.isActive, true);
        reads++;
        return { sort: () => ({ lean: async () => documents }) };
      },
      create: async (data) => {
        const created = { _id: "2", ...data, isActive: true };
        documents = [...documents, created];
        return created;
      },
    };
    const controllerModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(require.resolve(`../controllers/admin/${name}.controller`), "utf8"), {
      module: controllerModule,
      require(key) {
        if (key.includes(`models/admin/${modelName}`)) return model;
        if (key.includes("legalResponseCache")) return caches;
        if (key.includes("api.response")) return { apiResponse: {} };
        throw new Error(`Unexpected dependency: ${key}`);
      },
    });
    const routes = [];
    const router = {};
    for (const method of ["get", "post", "patch", "delete"]) {
      router[method] = (path, ...handlers) => routes.push({ method, path, handlers });
    }
    const routeModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(require.resolve(`../routes/admin/${name}.routes`), "utf8"), {
      module: routeModule,
      require(key) {
        if (key === "express") return { Router: () => router };
        if (key.includes("legalResponseCache")) return caches;
        if (key.includes("controller")) return controllerModule.exports;
        if (key.includes("adminAuth")) return (_req, _res, next) => next();
        if (key.includes("permissionMiddleware")) return { requireAdminPermission: () => (_req, _res, next) => next() };
        throw new Error(`Unexpected dependency: ${key}`);
      },
    });
    async function request(method, path, body = {}) {
      const res = {
        statusCode: 200, headers: {},
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; },
        removeHeader(key) { delete this.headers[key]; },
        setHeader(key, value) { this.headers[key] = value; },
      };
      const { handlers } = routes.find((route) => route.method === method && route.path === path);
      const run = (index) => handlers[index]?.({ body }, res, () => run(index + 1));
      await run(0);
      return res;
    }
    const first = await request("get", "/active");
    const second = await request("get", "/active");
    assert.equal(reads, 1);
    assert.equal(second.body.data[0].content, "<h2>Full content</h2>");
    assert.equal(first.headers["Cache-Control"], "public, max-age=0, s-maxage=60");
    const saved = await request("post", "/", { title: "New document", content: "<p>New terms</p>" });
    assert.equal(saved.statusCode, 201);
    const refreshed = await request("get", "/active");
    assert.equal(reads, 2);
    assert.equal(refreshed.body.data.length, 2);
  });
}
