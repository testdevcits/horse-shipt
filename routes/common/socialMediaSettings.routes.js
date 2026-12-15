const express = require("express");
const publicResponseCache = require("../../middleware/common/publicResponseCache");
const router = express.Router();
const {
  getSocialMediaSettings,
} = require("../../controllers/admin/socialMediaSettings.controller");

router.get("/", publicResponseCache({ ttlSeconds: 60 }), getSocialMediaSettings);

module.exports = router;
