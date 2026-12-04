const mongoose = require('mongoose');
const literal = text => String(text).slice(0, 200).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function buildNotificationFilter(params = {}, customerIds = []) {
  const query = {};
  const and = [];
  if (['customer', 'shipper', 'admin', 'super-admin'].includes(params.role)) query.role = params.role;
  if (params.status === 'read') query.read = true;
  if (params.status === 'unread') query.read = false;
  for (const key of ['event', 'type']) if (typeof params[key] === 'string' && params[key].trim()) query[key] = params[key].trim().slice(0, 200);
  if (typeof params.search === 'string' && params.search.trim()) {
    const regex = new RegExp(literal(params.search.trim()), 'i');
    and.push({ $or: ['title', 'message', 'event', 'type'].map(key => ({ [key]: regex })) });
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
  if (typeof params.customer === 'string' && params.customer.trim()) {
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
