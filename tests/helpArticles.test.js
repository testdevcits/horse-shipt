const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readerFilter, articleInput, safeResourceUrl } = require('../utils/helpArticlePolicy');
const valid = { title: 'Create a shipment', category: 'Shipments', content: '1. Sign in.\n2. Create a shipment.', visibility: 'public', status: 'draft' };
test('anonymous and member readers see published articles only, never staff files', () => {
  assert.deepEqual(readerFilter(false), { status: 'published', visibility: { $in: ['public'] } });
  assert.deepEqual(readerFilter(true), { status: 'published', visibility: { $in: ['public', 'members'] } });
});
test('editor validates content, status, visibility and resource URLs', () => {
  assert.equal(articleInput(valid).status, 'draft');
  for (const invalid of [{ title: '' }, { content: ' ' }, { visibility: 'all' }, { status: 'anything' },
    { resources: [{ label: 'Bad', type: 'image', url: 'javascript:alert(1)' }] },
    { resources: [{ label: 'Bad', type: 'link', url: 'https://user:pass@example.com/file' }] }]) {
    assert.throws(() => articleInput({ ...valid, ...invalid }), { status: 400 });
  }
  assert.equal(safeResourceUrl('https://example.com/guide.pdf'), true);
  assert.equal(safeResourceUrl('data:text/html,test'), false);
  assert.deepEqual(articleInput({ ...valid, admin: true }).resources, []);
});

// Exercise the real route handlers and auth middleware with an isolated database adapter.
function harness() {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const express = { Router: () => {
    const stack = [];
    const router = { stack };
    for (const method of ['use', 'get', 'post', 'put']) router[method] = (...args) => stack.push({ method, args });
    return router;
  } };
  const records = [
    { _id: 'public', ...valid, status: 'published' },
    { _id: 'members', ...valid, visibility: 'members', status: 'published' },
    { _id: 'staff', ...valid, visibility: 'staff', status: 'published' },
    { _id: 'draft', ...valid },
  ];
  const matches = filter => records.filter(r => (!filter._id || r._id === filter._id) &&
    (!filter.status || r.status === filter.status) &&
    (!filter.visibility || filter.visibility.$in.includes(r.visibility)));
  let lastFilter;
  const Article = {
    find: filter => {
      lastFilter = filter;
      const query = { select: () => query, sort: () => query, skip: () => query, limit: () => query, lean: async () => matches(filter) };
      return query;
    },
    countDocuments: async filter => matches(filter).length,
    distinct: async (_, filter) => [...new Set(matches(filter).map(r => r.category))],
    findOne: filter => ({ lean: async () => matches(filter)[0] }),
    create: async data => ({ _id: 'new', ...data }),
    findByIdAndUpdate: async (id, data) => records.some(r => r._id === id) ? { _id: id, ...data } : null,
  };
  const model = { findById: id => ({ select: () => ({ lean: async () => id === 'blocked' ? { isActive: false } : { isActive: true } }) }) };
  const dependencies = {
    express, jsonwebtoken: { verify: token => { if (token === 'expired') throw new Error(); return { id: token, role: 'customer' }; } },
    mongoose: { isValidObjectId: () => true },
    '../../models/common/HelpArticle': Article,
    '../../models/customer/customerModel': model, '../../models/shipper/shipperModel': model,
    '../../middleware/admin/adminAuth': (req, res, next) => { if (!req.admin) return res.status(401).json({}); next(); },
    '../../middleware/admin/permissionMiddleware': require('../middleware/admin/permissionMiddleware'),
    '../../utils/helpArticlePolicy': require('../utils/helpArticlePolicy'),
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../routes/common/helpArticle.routes'), 'utf8'), {
    require: key => dependencies[key], module, exports: module.exports, process: { env: {} }, URL, console,
  });
  async function request(router, method, route, input = {}) {
    const req = { headers: {}, params: {}, query: {}, ...input };
    const response = { statusCode: 200, body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }, set() { return this; } };
    const middleware = router.stack.filter(s => s.method === 'use').flatMap(s => s.args);
    const handler = router.stack.find(s => s.method === method && s.args[0] === route).args.slice(1);
    for (const fn of [...middleware, ...handler]) {
      let continued = false;
      await fn(req, response, () => { continued = true; });
      if (!continued) break;
    }
    return response;
  }
  return { ...module.exports, request, getLastFilter: () => lastFilter };
}
test('public lists and direct URLs cannot reveal drafts, staff or member content', async () => {
  const h = harness();
  const list = await h.request(h.publicHelpRouter, 'get', '/');
  assert.deepEqual(list.body.articles.map(r => r._id), ['public']);
  for (const id of ['members', 'staff', 'draft']) {
    const result = await h.request(h.publicHelpRouter, 'get', '/:id', { params: { id } });
    assert.equal(result.statusCode, 404);
    assert.equal(result.body.article, undefined);
  }
});
test('active members can read member guides; blocked/expired sessions are rejected', async () => {
  const h = harness();
  const result = await h.request(h.publicHelpRouter, 'get', '/:id', { params: { id: 'members' }, headers: { authorization: 'Bearer active' } });
  assert.equal(result.body.article._id, 'members');
  for (const token of ['blocked', 'expired']) {
    const denied = await h.request(h.publicHelpRouter, 'get', '/', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(denied.statusCode, 401);
  }
  const staff = await h.request(h.publicHelpRouter, 'get', '/:id', { params: { id: 'staff' }, headers: { authorization: 'Bearer active' } });
  assert.equal(staff.statusCode, 404);
});
test('admin editing requires the existing support permission and allows draft/publish changes', async () => {
  const h = harness();
  assert.equal((await h.request(h.adminHelpRouter, 'post', '/', { body: valid })).statusCode, 401);
  assert.equal((await h.request(h.adminHelpRouter, 'post', '/', { admin: { role: 'admin', permissions: [] }, body: valid })).statusCode, 403);
  const admin = { role: 'admin', permissions: ['support:list'] };
  const created = await h.request(h.adminHelpRouter, 'post', '/', { admin, body: valid });
  assert.equal(created.statusCode, 201); assert.equal(created.body.article.status, 'draft');
  const published = await h.request(h.adminHelpRouter, 'put', '/:id', { admin, params: { id: 'draft' }, body: { ...valid, status: 'published', visibility: 'members' } });
  assert.equal(published.body.article.status, 'published');
  assert.equal(published.body.article.visibility, 'members');
});
test('search is treated as literal text, rather than executable regular expression', async () => {
  const h = harness();
  await h.request(h.publicHelpRouter, 'get', '/', { query: { search: '.*' } });
  assert.equal(h.getLastFilter().$or[0].title.$regex, '\\.\\*');
});
