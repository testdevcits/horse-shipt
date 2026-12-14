const { apiResponse } = require("../../responses/api.response");
const CustomerNotification = require("../../models/customer/CustomerNotificationModel");
const CUSTOMER_NOTIFICATION_TYPES = new Set([
  "newQuote",
  "offerInteraction",
  "newMessage",
  "question",
  "newReview",
  "upcomingShipment",
  "shipmentUpdates",
]);

// ---------------- Get Current User Notification Settings ----------------
exports.getSettings = async (req, res) => {
  try {
    const userId = req.user._id;

    let notification = await CustomerNotification.findOneAndUpdate(
      { user: userId },
      { $setOnInsert: { user: userId } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    if (notification.settings.question === undefined) {
      notification.settings.question = true;
      await notification.save();
    }

    return res.status(200).json({
      success: true,
      message: apiResponse.NOTIFICATION_SETTINGS_FETCHED_SUCCESSFULLY,
      data: notification.settings,
    });
  } catch (err) {
    
    return res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_FETCH_NOTIFICATION_SETTINGS,
    });
  }
};

// ---------------- Update a Single Notification Setting ----------------
exports.updateSetting = async (req, res) => {
  try {
    const userId = req.user._id;
    const { type } = req.params; // e.g., newQuote, newMessage
    const { value } = req.body; // true/false

    if (!CUSTOMER_NOTIFICATION_TYPES.has(type)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_NOTIFICATION_TYPE,
      });
    }
    if (typeof value !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "Notification value must be true or false",
      });
    }

    const notification = await CustomerNotification.findOneAndUpdate(
      { user: userId },
      {
        $set: { [`settings.${type}`]: value },
        $setOnInsert: { user: userId },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true }
    );

    return res.status(200).json({
      success: true,
      message: `${type} notification updated successfully`,
      data: notification.settings,
    });
  } catch (err) {
    
    return res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_UPDATE_NOTIFICATION_SETTING,
    });
  }
};
