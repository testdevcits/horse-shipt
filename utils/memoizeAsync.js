// Bounded process-local cache for expensive reads. Never caches failures.
module.exports = (load, { ttlMs = 5000, maxEntries = 64 } = {}) => {
  const entries = new Map();
  return (key, ...args) => {
    const cached = entries.get(key);
    if (cached && (cached.pending || cached.expiresAt > Date.now())) return cached.promise;
    const entry = { pending: true, expiresAt: 0 };
    entry.promise = Promise.resolve().then(() => load(...args)).then((value) => {
      entry.pending = false;
      entry.expiresAt = Date.now() + ttlMs;
      return value;
    }, (error) => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    });
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return entry.promise;
  };
};
