const clean = (value, limit = 150) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);

function formatDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toLocaleDateString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
}

function formatRange(range) {
  const start = formatDate(range?.start);
  const end = formatDate(range?.end);
  if (!start && !end) return 'To be confirmed';
  if (start && end && start !== end) return `${start} - ${end}`;
  return start || end;
}

// Stripe renders this plain-text payment description in the receipt summary.
// Keep room for every label and the login instruction within its 1,000-character limit.
function buildShipmentReceiptSummary(quote) {
  const shipment = quote.shipment || {};
  const names = (shipment.horses || []).map(horse =>
    clean(horse.registeredName || horse.barnName, 100)).filter(Boolean);
  let horses = names.join(', ');
  if (horses.length > 350) horses = `${horses.slice(0, 320)}… (see shipment for full horse details)`;
  return [
    `HorseShipt shipment: ${clean(shipment.shipmentCode || shipment._id, 80) || 'Shipment booking'}`,
    `Horse(s): ${horses || 'See shipment details'}`,
    `Pickup dates: ${formatRange(shipment.pickupDateRange)}`,
    `Delivery dates: ${formatRange(shipment.deliveryDateRange)}`,
    `Shipper: ${clean(quote.shipper?.name) || 'See shipment details'}`,
    'Log in to https://horseshipt.com to view your shipment details and track your shipment.',
  ].join('\n');
}

module.exports = { buildShipmentReceiptSummary };
