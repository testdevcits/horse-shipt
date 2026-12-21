const mongoose = require("mongoose");

const userNotificationSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      enum: ["customer", "shipper", "admin", "super-admin"],
      required: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    },
    event: { type: String, default: "" },
    type: { type: String, default: "notification" },
    title: { type: String, default: "Notification" },
    message: { type: String, required: true },
    data: { type: mongoose.Schema.Types.Mixed, default: null },
    read: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

userNotificationSchema.index({ role: 1, user: 1, createdAt: -1 });
// Supports the unread-count query without scanning all notifications for a user.
userNotificationSchema.index({ role: 1, user: 1, read: 1, createdAt: -1 });

userNotificationSchema.index({ event: 1, createdAt: -1 });
userNotificationSchema.index({ type: 1, createdAt: -1 });
userNotificationSchema.index({ "data.customerId": 1, createdAt: -1 });
userNotificationSchema.index(
  {
    title: "text",
    message: "text",
    event: "text",
    type: "text",
    "data.customerName": "text",
    "data.customerEmail": "text",
    "data.customerId": "text",
    "data.userId": "text",
  },
  { name: "admin_notification_search_text" }
);

// The admin audit list is ordered across all roles; header reads use user indexes.
userNotificationSchema.index({ createdAt: -1 });

module.exports = mongoose.model("UserNotification", userNotificationSchema);
