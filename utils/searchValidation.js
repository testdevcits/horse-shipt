const MAX_SEARCH_LENGTH = 200;

const normalizeSearch = (value, field = "search") => {
  if (value === undefined) return "";
  let message;
  if (typeof value !== "string") message = `${field} must be a string`;
  else if (value.length > MAX_SEARCH_LENGTH) message = `${field} must be at most ${MAX_SEARCH_LENGTH} characters`;
  else if (/[\u0000-\u001f\u007f]/.test(value)) message = `${field} must not contain control characters`;
  if (message) {
    throw Object.assign(new Error(message), { status: 400, errors: { [field]: message } });
  }
  return value.trim();
};
const escapeSearch = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const searchPattern = (value, field = "search") => escapeSearch(normalizeSearch(value, field));
module.exports = { MAX_SEARCH_LENGTH, normalizeSearch, escapeSearch, searchPattern };
