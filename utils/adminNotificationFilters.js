const mongoose = require('mongoose');
const { normalizeSearch, escapeSearch } = require('./searchValidation');
const literal = escapeSearch;
function buildNotificationFilter(params = {}, customerIds = []) {
  const query = {};
  const search = normalizeSearch(params.search);
  const customer = normalizeSearch(params.customer, "customer");
  const and = [];
  if (['customer', 'shipper', 'admin', 'super-admin'].includes(params.role)) query.role = params.role;
  if (params.status === 'read') query.read = true;
  if (params.status === 'unread') query.read = false;
  for (const key of ['event', 'type']) {
    const value = normalizeSearch(params[key], key);
    if (value) query[key] = value;
  }
  const categories = {
    quote: /quote/i,
    shipment: /shipment/i,
    vehicle: /vehicle|driver/i,
    chat: /chat|message/i,
  };
  const category = String(params.category || '').trim().toLowerCase();
  if (categories[category]) query.event = categories[category];
  if (search) {
    query.$text = { $search: search };
  }
  const dates = {};
  for (const [key, op] of [['from', '$gte'], ['to', '$lt']]) {
    if (!params[key]) continue;
    const text = String(params[key]);
    const date = new Date(`${text}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== text) {
      const error = new Error('Select a valid date range.'); error.status = 400; throw error;
    }
    dates[op] = op === '$lt' ? new Date(+date + 86400000) : date;
  }
  if (dates.$gte && dates.$lt && dates.$gte >= dates.$lt) {
    const error = new Error('Start date must be on or before end date.'); error.status = 400; throw error;
  }
  if (Object.keys(dates).length) query.createdAt = dates;
  if (customer) {
    const ids = customerIds.flatMap(id => {
      const value = String(id); return mongoose.isValidObjectId(value) ? [value, new mongoose.Types.ObjectId(value)] : [value];
    });
    and.push({ $or: [
      { role: 'customer', user: { $in: ids } },
      { 'data.customerId': { $in: ids } },
      { 'data.role': 'customer', 'data.userId': { $in: ids } },
      { 'data.requesterRole': 'customer', 'data.requesterId': { $in: ids } },
    ] });
  }
  if (and.length) query.$and = and;
  return query;
}
module.exports = { buildNotificationFilter, literal };
