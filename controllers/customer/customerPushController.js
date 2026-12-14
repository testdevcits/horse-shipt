const { apiResponse } = require("../../responses/api.response");
const webpush = require("web-push");
const CustomerNotification = require("../../models/customer/CustomerNotificationModel");

// ----------------- Set VAPID keys -----------------
webpush.setVapidDetails(
  "mailto:citstestjitu@gmail.com",
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

// ----------------- Subscribe to Push -----------------
exports.subscribeToPush = async (req, res) => {
  try {
    const { subscription } = req.body;
    const endpoint = subscription?.endpoint;
    const keys = subscription?.keys;
    let endpointUrl;
    try {
      endpointUrl = new URL(endpoint);
    } catch (_error) {
      endpointUrl = null;
    }
    if (
      !endpointUrl ||
      endpointUrl.protocol !== "https:" ||
      typeof keys?.p256dh !== "string" ||
      !keys.p256dh ||
      typeof keys?.auth !== "string" ||
      !keys.auth
    ) {
      return res
        .status(400)
        .json({ success: false, message: apiResponse.SUBSCRIPTION_REQUIRED });
    }

    await CustomerNotification.findOneAndUpdate(
      { user: req.user._id },
      {
        $set: { subscription },
        $setOnInsert: { user: req.user._id },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true }
    );

    res.status(200).json({ success: true, message: apiResponse.SUBSCRIBED_SUCCESSFULLY });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.FAILED_TO_SUBSCRIBE });
  }
};

// ----------------- Send Test Notification -----------------
exports.sendTestNotification = async (req, res) => {
  try {
    const notif = await CustomerNotification.findOne({ user: req.user._id });
    if (!notif || !notif.subscription)
      return res
        .status(400)
        .json({ success: false, message: apiResponse.NO_PUSH_SUBSCRIPTION_FOUND });

    const payload = JSON.stringify({
      title: "Test Notification",
      body: "This is a test notification from HorseShipt!",
      type: "test",
    });

    try {
      await webpush.sendNotification(notif.subscription, payload);
    } catch (err) {
      // Handle expired or unsubscribed subscriptions
      if (err.statusCode === 410 || err.statusCode === 404) {
        notif.subscription = null;
        await notif.save();
        return res.status(400).json({
          success: false,
          message:
            apiResponse.PUSH_SUBSCRIPTION_HAS_EXPIRED_OR_UNSUBSCRIBED_PLEASE_RESUBSCRIBE,
        });
      }
      throw err; // re-throw other errors
    }

    res.status(200).json({ success: true, message: apiResponse.TEST_NOTIFICATION_SENT });
  } catch (err) {
    
    res
      .status(500)
      .json({ success: false, message: apiResponse.FAILED_TO_SEND_NOTIFICATION });
  }
};
