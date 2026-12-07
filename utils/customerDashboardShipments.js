const filters = ['all', 'draft', 'open', 'quoted', 'in_progress', 'completed'];
function dashboardStatus(shipment, acceptedQuote, quoteCount = 0) {
  if (shipment.status === 'delivered' || shipment.isCompleted) return 'completed';
  if (shipment.status === 'cancelled') return 'cancelled';
  if (acceptedQuote || ['assigned', 'picked', 'in_transit'].includes(shipment.status)) return 'in_progress';
  if (shipment.publish !== true) return 'draft';
  return quoteCount > 0 ? 'quoted' : 'open';
}
function paginateDashboard(shipments, query) {
  const filter = query.filter || 'all';
  if (!filters.includes(filter)) {
    const error = new Error('Invalid shipment filter.'); error.status = 400; throw error;
  }
  const limit = Math.min(20, Math.max(1, parseInt(query.limit, 10) || 4));
  const filtered = shipments.filter(s => filter === 'all' || s.dashboardStatus === filter);
  const totalPages = Math.max(1, Math.ceil(filtered.length / limit));
  const page = Math.min(totalPages, Math.max(1, parseInt(query.page, 10) || 1));
  return { shipments: filtered.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: filtered.length, totalPages } };
}
module.exports = { dashboardStatus, paginateDashboard };
