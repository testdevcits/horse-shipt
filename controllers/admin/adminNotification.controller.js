const { normalizeSearch } = require("../../utils/searchValidation");
const HorseAdmin = require("../../models/admin/Admin");
const Customer = require("../../models/customer/customerModel");
const { categories, normalizePreferences, validatePreferences } = require("../../utils/adminNotificationPolicy");
const { buildNotificationFilter, literal } = require("../../utils/adminNotificationFilters");
const AdminSettings = require("../../models/admin/AdminSettings");
const UserNotification = require("../../models/common/UserNotification");
const mongoose = require("mongoose");

const getAdminSettings = async () => {
  let settings = await AdminSettings.findOne();
  if (!settings) {
    settings = await AdminSettings.create({});
  }
  if (!settings.notifications) {
    settings.notifications = {};
  }
  if (settings.notifications.inApp === undefined) {
    settings.notifications.inApp = settings.notificationEnabled !== false;
  }
  if (settings.notifications.email === undefined) {
    settings.notifications.email = true;
  }
  if (settings.notifications.emailRecipient === undefined) {
    settings.notifications.emailRecipient = "";
  }
  if (settings.isModified?.()) {
    await settings.save();
  }
  return settings;
};

const isValidEmail = (email = "") => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const formatSettings = (settings) => ({
  sharedEmailPreferences: normalizePreferences(settings.sharedEmailPreferences),
  notificationEnabled: settings.notifications?.inApp !== false,
  notifications: {
    inApp: settings.notifications?.inApp !== false,
    email: settings.notifications?.email !== false,
    emailRecipient: settings.notifications?.emailRecipient || "",
  },
});

exports.getNotificationSettings = async (_req, res) => {
  try {
    const settings = await getAdminSettings();

    return res.json({
      success: true,
      data: formatSettings(settings),
    });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to fetch admin notification settings",
    });
  }
};

exports.updateNotificationSettings = async (req, res) => {
  try {
    const notificationEnabled = req.body?.notificationEnabled;
    const notifications = req.body?.notifications || {};

    const hasLegacyValue = typeof notificationEnabled === "boolean";
    const hasInAppValue = typeof notifications.inApp === "boolean";
    const hasEmailValue = typeof notifications.email === "boolean";
    const hasEmailRecipientValue =
      Object.prototype.hasOwnProperty.call(notifications, "emailRecipient");

    const sharedPrefs = req.body?.sharedEmailPreferences;
    if (sharedPrefs) validatePreferences(sharedPrefs);
    if (
      !sharedPrefs && !hasLegacyValue &&
      !hasInAppValue &&
      !hasEmailValue &&
      !hasEmailRecipientValue
    ) {
      return res.status(400).json({
        success: false,
        message: "Provide at least one notification setting",
      });
    }

    const current = await getAdminSettings();
    const nextEmailRecipient = hasEmailRecipientValue
      ? String(notifications.emailRecipient || "").trim().toLowerCase()
      : current.notifications?.emailRecipient || "";

    if (nextEmailRecipient && !isValidEmail(nextEmailRecipient)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid admin notification email",
        errors: { emailRecipient: "Enter a valid email address" },
      });
    }

    const nextInApp = hasInAppValue
      ? notifications.inApp
      : hasLegacyValue
      ? notificationEnabled
      : current.notifications?.inApp !== false;
    const nextEmail = hasEmailValue
      ? notifications.email
      : current.notifications?.email !== false;

    const settings = await AdminSettings.findOneAndUpdate(
      {},
      {
        $set: {
          ...(sharedPrefs ? { sharedEmailPreferences: normalizePreferences(sharedPrefs) } : {}),
          notificationEnabled: nextInApp,
          "notifications.inApp": nextInApp,
          "notifications.email": nextEmail,
          "notifications.emailRecipient": nextEmailRecipient,
        },
      },
      { new: true, upsert: true, runValidators: true }
    );

    return res.json({
      success: true,
      message: "Admin notification settings updated",
      data: formatSettings(settings),
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    
    return res.status(500).json({
      success: false,
      message: "Failed to update admin notification settings",
    });
  }
};

exports.getNotifications = async (req, res) => {
  try {
    const customerSearch = normalizeSearch(req.query.customer, "customer");
    // Validate before settings/customer database reads, including socket requests.
    normalizeSearch(req.query.search);
    normalizeSearch(req.query.event, "event");
    normalizeSearch(req.query.type, "type");
    const settings = await getAdminSettings();
    const notificationEnabled = settings.notifications?.inApp !== false;

    if (!notificationEnabled) {
      return res.json({
        success: true,
        data: [],
        summary: { total: 0, unread: 0, enabled: false },
        pagination: {
          page: 1,
          limit: Number(req.query.limit) || 10,
          total: 0,
          totalPages: 1,
          hasNextPage: false,
        },
      });
    }

    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 100000);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const skip = (page - 1) * limit;
    let customerIds = [];
    if (customerSearch) {
      const search = customerSearch;
      const pattern = new RegExp(literal(search), 'i');
      const filter = { $or: [{ name: pattern }, { email: pattern }, ...(mongoose.isValidObjectId(search) ? [{ _id: search }] : [])] };
      customerIds = (await Customer.find(filter).select('_id').limit(100).lean()).map(c => c._id);
    }
    const query = buildNotificationFilter(req.query, customerIds);

    const includeFilters = req.query.includeFilters === "true";
    const includeUnreadCount = req.query.includeUnread !== "false";
    const [notifications, total, unread, events, types] = await Promise.all([
      UserNotification.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      UserNotification.countDocuments(query),
      includeUnreadCount
        ? query.read === true
          ? Promise.resolve(0)
          : UserNotification.countDocuments({ ...query, read: false })
        : Promise.resolve(undefined),
      includeFilters ? UserNotification.distinct("event") : Promise.resolve(null),
      includeFilters ? UserNotification.distinct("type") : Promise.resolve(null),
    ]);

    const totalPages = Math.max(Math.ceil(total / limit), 1);

    return res.json({
      success: true,
      data: notifications,
      ...(includeFilters && {
        filters: { events: events.filter(Boolean).sort(), types: types.filter(Boolean).sort() },
      }),
      summary: { total, ...(includeUnreadCount && { unread }), enabled: true },
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
      },
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    
    return res.status(500).json({
      success: false,
      message: "Failed to fetch admin notifications",
    });
  }
};

const normalizeIds = (ids = []) =>
  (Array.isArray(ids) ? ids : [])
    .map((id) => id?.toString?.() || "")
    .filter((id) => mongoose.Types.ObjectId.isValid(id));

exports.markNotificationsRead = async (req, res) => {
  try {
    const ids = normalizeIds(req.body?.ids);
    const markAll = req.body?.all === true;
    const adminId = req.admin?._id || req.admin?.id || req.user?._id;
    const adminRole = req.admin?.role || req.user?.role;

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    if (!markAll && !ids.length) {
      return res.status(400).json({
        success: false,
        message: "Select at least one notification",
      });
    }

    const query = {
      user: adminId,
      role: adminRole,
      read: false,
      ...(markAll ? {} : { _id: { $in: ids } }),
    };

    const result = await UserNotification.updateMany(query, {
      $set: { read: true },
    });

    return res.json({
      success: true,
      message: "Notifications marked as read",
      data: { modifiedCount: result.modifiedCount || 0 },
    });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to mark notifications read",
    });
  }
};

exports.deleteNotifications = async (req, res) => {
  try {
    const ids = normalizeIds(req.body?.ids);

    if (!ids.length) {
      return res.status(400).json({
        success: false,
        message: "Select at least one notification",
      });
    }

    const result = await UserNotification.deleteMany({ _id: { $in: ids } });

    return res.json({
      success: true,
      message: "Notifications deleted successfully",
      data: { deletedCount: result.deletedCount || 0 },
    });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to delete notifications",
    });
  }
};

exports.deleteNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(notificationId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid notification id",
      });
    }

    const deleted = await UserNotification.findByIdAndDelete(notificationId);

    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Notification not found",
      });
    }

    return res.json({
      success: true,
      message: "Notification deleted successfully",
    });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to delete notification",
    });
  }
};


exports.getMyEmailPreferences = async (req, res) => {
  const admin = await HorseAdmin.findById(req.admin.id).select('email notificationEmailPreferences').lean();
  if (!admin) return res.status(404).json({ message: 'Admin not found' });
  const settings = await getAdminSettings();
  res.json({ success: true, data: normalizePreferences(admin.notificationEmailPreferences), categories,
    email: admin.email, emailEnabled: settings.notifications?.email !== false });
};
exports.updateMyEmailPreferences = async (req, res) => {
  try {
    const preferences = validatePreferences(req.body);
    const admin = await HorseAdmin.findByIdAndUpdate(req.admin.id,
      { $set: { notificationEmailPreferences: { ...preferences, customized: true } } }, { new: true, runValidators: true });
    if (!admin) return res.status(404).json({ message: 'Admin not found' });
    res.json({ success: true, data: normalizePreferences(admin.notificationEmailPreferences), message: 'Email preferences saved' });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    throw error;
  }
};
