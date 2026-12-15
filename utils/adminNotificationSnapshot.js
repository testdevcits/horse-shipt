const AdminSettings = require("../models/admin/AdminSettings");
const UserNotification = require("../models/common/UserNotification");

// The header only needs the signed-in admin's latest items and counters.
// Do not run global filter/distinct queries or hydrate Mongoose documents here.
module.exports = async (admin) => {
  const query = { user: admin.id || admin._id, role: admin.role };
  const [settings, notifications, total, unread] = await Promise.all([
    AdminSettings.findOne().select("notifications.inApp notificationEnabled").lean(),
    UserNotification.find(query).sort({ createdAt: -1 }).limit(5)
      .select("title message event type read createdAt data role user").lean(),
    UserNotification.countDocuments(query),
    UserNotification.countDocuments({ ...query, read: false }),
  ]);
  const enabled = settings?.notifications?.inApp ?? settings?.notificationEnabled ?? true;
  return {
    success: true,
    summary: { total: enabled ? total : 0, unread: enabled ? unread : 0, enabled },
    notifications: enabled ? notifications : [],
  };
};
