const categories = [
  { key: 'customerSignups', label: 'New customer signups' },
  { key: 'shipperSignups', label: 'New shipper signups' },
  { key: 'deliveries', label: 'Completed deliveries' },
  { key: 'shipments', label: 'Shipment activity' },
  { key: 'quotes', label: 'Quote activity' },
  { key: 'payments', label: 'Payments' },
  { key: 'support', label: 'Support tickets' },
  { key: 'messages', label: 'Chat messages' },
  { key: 'newsletter', label: 'Newsletter activity' },
  { key: 'other', label: 'Other activity' },
];
const keys = categories.map(c => c.key);
const normalizePreferences = value => ({ enabled: value?.enabled !== false,
  categories: Object.fromEntries(keys.map(key => [key, value?.categories?.[key] !== false])) });
function notificationCategory({ event = '', type = '', data = {} }) {
  const name = `${event} ${type}`.toLowerCase();
  if (name.includes('new_user_signup')) return data?.role === 'customer' ? 'customerSignups' : data?.role === 'shipper' ? 'shipperSignups' : 'other';
  if (/deliver.*(complete|confirm)|shipment_delivered/.test(name)) return 'deliveries';
  if (/payment|refund|payout|invoice|subscription/.test(name)) return 'payments';
  if (/support|ticket/.test(name)) return 'support';
  if (/chat|message/.test(name)) return 'messages';
  if (/newsletter/.test(name)) return 'newsletter';
  if (/quote/.test(name)) return 'quotes';
  if (/shipment|vehicle|pickup/.test(name)) return 'shipments';
  return 'other';
}
function validatePreferences(value) {
  if (!value || typeof value.enabled !== 'boolean' || !value.categories ||
      Object.keys(value.categories).some(k => !keys.includes(k)) ||
      keys.some(key => typeof value.categories[key] !== 'boolean')) {
    const error = new Error('Provide an email enabled flag and a boolean for each notification category.');
    error.status = 400; throw error;
  }
  return normalizePreferences(value);
}
function recipientsFor(settings, admins, notification) {
  if (settings.email === false) return [];
  const category = notificationCategory(notification);
  const shared = settings.emailRecipient?.trim().toLowerCase();
  const emails = admins.filter(admin => {
    const prefs = normalizePreferences(admin.notificationEmailPreferences);
    const personalDelivery = !shared || admin.email?.toLowerCase() === shared || admin.notificationEmailPreferences?.customized === true;
    return personalDelivery && prefs.enabled && prefs.categories[category];
  }).map(a => a.email).filter(Boolean);
  // A configured shared inbox is independent of personal inbox preferences.
  // If it is an admin's own address, that account's preferences take precedence.
  if (shared && !admins.some(a => a.email?.toLowerCase() === shared) &&
      normalizePreferences(settings.sharedEmailPreferences).enabled &&
      normalizePreferences(settings.sharedEmailPreferences).categories[category]) emails.push(shared);
  return [...new Set(emails.map(email => email.trim().toLowerCase()))];
}
module.exports = { categories, normalizePreferences, notificationCategory, validatePreferences, recipientsFor };
