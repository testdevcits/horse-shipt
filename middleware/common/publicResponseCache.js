// Only attach to public endpoints whose JSON does not depend on the user.
// Each route gets a bounded, single-entry cache; database errors are never cached.
const publicResponseCache = ({ ttlSeconds = 60, now = Date.now } = {}) => {
  let cached = null;

  const setPublicHeaders = (res, remainingSeconds) => {
    res.removeHeader("Pragma");
    res.removeHeader("Expires");
    res.removeHeader("Surrogate-Control");
    res.setHeader(
      "Cache-Control",
      `public, max-age=0, s-maxage=${remainingSeconds}`
    );
  };

  const middleware = (_req, res, next) => {
    if (cached && cached.expiresAt > now()) {
      setPublicHeaders(res, Math.max(1, Math.floor((cached.expiresAt - now()) / 1000)));
      return res.status(200).json(cached.body);
    }

    const originalJson = res.json;
    res.json = function (body) {
      if (this.statusCode === 200 && body?.success === true) {
        cached = { body, expiresAt: now() + ttlSeconds * 1000 };
        setPublicHeaders(this, ttlSeconds);
      }
      return originalJson.call(this, body);
    };
    return next();
  };

  middleware.clear = () => { cached = null; };
  return middleware;
};

module.exports = publicResponseCache;
