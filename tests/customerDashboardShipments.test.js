const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dashboardStatus, paginateDashboard } = require('../utils/customerDashboardShipments');
test('maps the five customer shipment stages with correct priority', () => {
  assert.equal(dashboardStatus({ publish: false, status: 'pending' }), 'draft');
  assert.equal(dashboardStatus({ publish: true, status: 'pending' }), 'open');
  assert.equal(dashboardStatus({ publish: true, status: 'open_for_offers' }, null, 2), 'quoted');
  assert.equal(dashboardStatus({ publish: true, status: 'pending' }, { status: 'accepted' }, 2), 'in_progress');
  for (const status of ['assigned', 'picked', 'in_transit']) assert.equal(dashboardStatus({ status }), 'in_progress');
  assert.equal(dashboardStatus({ status: 'delivered' }, {}, 2), 'completed');
  assert.equal(dashboardStatus({ status: 'pending', isCompleted: true }), 'completed');
  assert.equal(dashboardStatus({ publish: true, status: 'cancelled' }, null, 3), 'cancelled');
});
test('filter applies before pagination and later matching shipments remain accessible', () => {
  const shipments = Array.from({ length: 9 }, (_, i) => ({ _id: i, dashboardStatus: i < 2 ? 'open' : 'quoted' }));
  const first = paginateDashboard(shipments, { filter: 'quoted', limit: 4 });
  assert.equal(first.shipments[0]._id, 2);
  assert.equal(first.pagination.total, 7);
  assert.equal(first.pagination.totalPages, 2);
  const next = paginateDashboard(shipments, { filter: 'quoted', limit: 4, page: 2 });
  assert.deepEqual(next.shipments.map(s => s._id), [6, 7, 8]);
  assert.equal(paginateDashboard(shipments, { filter: 'completed', page: 5 }).pagination.page, 1);
  assert.throws(() => paginateDashboard(shipments, { filter: 'invalid' }), { status: 400 });
});
test('dashboard endpoint scopes queries to the authenticated customer and excludes inactive quotes', async () => {
  const fs = require('fs'); const vm = require('vm');
  const source = fs.readFileSync(require.resolve('../controllers/customer/customerShipmentController'), 'utf8');
  const code = source.slice(source.indexOf('exports.getUpcomingShipmentsByCustomer ='), source.indexOf('// ==================== GET SHIPMENT BY ID'));
  let scope, match;
  const shipments = [{ _id: 'draft', publish: false }, { _id: 'open', publish: true }, { _id: 'quoted', publish: true }];
  const context = { exports: {}, console, Date, Map, dashboardStatus, paginateDashboard, apiResponse: {},
    CustomerShipment: { find: filter => { scope = filter; return { sort: () => ({ lean: async () => shipments }) }; } },
    ShipmentQuote: {
      find: () => ({ select: () => ({ lean: async () => [] }) }),
      aggregate: async pipeline => { match = pipeline[0].$match; return [{ _id: 'quoted', count: 1 }]; },
    }, attachQuestionSummary: async value => value,
    normalizeCustomerShipmentStatus: ({ shipment }) => shipment,
  };
  vm.runInNewContext(code, context);
  let body;
  const res = { status() { return this; }, json: data => { body = data; } };
  await context.exports.getUpcomingShipmentsByCustomer({ user: { _id: 'own-customer' }, query: { dashboard: 'true', filter: 'quoted' } }, res);
  assert.equal(scope.customer, 'own-customer');
  assert.equal(body.shipments.length, 1); assert.equal(body.shipments[0]._id, 'quoted');
  assert.equal(match.status, 'pending'); assert.equal(match.isActive.$ne, false); assert.equal(match.isCancelled.$ne, true);
  assert.ok(match.$or[1].expiresAt.$gt instanceof Date);
  await context.exports.getUpcomingShipmentsByCustomer({ user: { _id: 'own-customer' }, query: {} }, res);
  assert.equal(body.shipments.length, 3); assert.equal(body.pagination, undefined);
});
