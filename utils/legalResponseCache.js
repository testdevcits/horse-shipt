const publicResponseCache = require("../middleware/common/publicResponseCache");

// Public documents may be up to one minute old at the CDN. Admin reads and
// writes bypass this cache; successful writes also clear this instance's copy.
module.exports = {
  privacyPolicyCache: publicResponseCache({ ttlSeconds: 60 }),
  termsConditionCache: publicResponseCache({ ttlSeconds: 60 }),
};
