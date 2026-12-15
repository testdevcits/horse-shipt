const { privacyPolicyCache } = require("../../utils/legalResponseCache");
const express = require("express");
const router = express.Router();
const adminAuth = require("../../middleware/admin/adminAuth");
const { requireAdminPermission } = require("../../middleware/admin/permissionMiddleware");
const privacyController = require("../../controllers/admin/privacyPolicy.controller");
const canManageLegal = requireAdminPermission("legal:privacy_policy");

/**
 * =====================================
 * PRIVACY POLICY ROUTES
 * =====================================
 */

// Admin CRUD
router.post("/", adminAuth, canManageLegal, privacyController.createPrivacyPolicy);
router.get("/", adminAuth, canManageLegal, privacyController.getPrivacyPolicies);
router.patch("/:id", adminAuth, canManageLegal, privacyController.updatePrivacyPolicy);
router.delete("/:id", adminAuth, canManageLegal, privacyController.deletePrivacyPolicy);
router.patch(
  "/:id/status",
  adminAuth,
  canManageLegal,
  privacyController.updatePrivacyPolicyStatus
);

// Public Active Policy
router.get("/active", privacyPolicyCache, privacyController.getActivePrivacyPolicy);

module.exports = router;
