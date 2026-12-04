// =========================
// server.js
// =========================

const express = require("express");
const dotenv = require("dotenv");
const cors = require("cors");
const session = require("express-session");
const MongoStore = require("connect-mongo");
const passport = require("passport");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");

const connectDB = require("./config/db");
const {
  scheduleStripeAdminAuditLogCleanup,
} = require("./utils/stripeAdminAuditLogger");

// -------------------------
// Load Environment Variables
// -------------------------
dotenv.config({ path: ".env" });

// -------------------------
// Connect MongoDB
// -------------------------
connectDB().then(() => {
  if (!process.env.VERCEL) {
    require("./utils/trialReminderService").scheduleTrialReminders();
  }
});
scheduleStripeAdminAuditLogCleanup();

// -------------------------
// Initialize App
// -------------------------
const app = express();

// -------------------------
// Disable ETag (FIX 304 ISSUE)
// -------------------------
app.disable("etag");

// -------------------------
// Prevent API Caching (IMPORTANT)
// -------------------------
app.use((req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  next();
});

// -------------------------
// Allowed Origins
// -------------------------
const defaultAllowedOrigins = [
  "http://localhost:3000",
  "http://localhost:3001",
  "http://192.168.16.42:3000",
  "https://admin-horse-shipt.vercel.app",
  "https://horse-shipt-frontend.vercel.app",
  "https://horseshipt.com",
  "https://admin.horseshipt.com",
  "https://frontend.horseshipt.com",
  "http://horseshipt.com",
  "http://admin.horseshipt.com",
  "http://frontend.horseshipt.com",
  "http://52.14.251.189",
  "http://52.14.251.189:80",
  "http://52.14.251.189:3000",
  "http://52.14.251.189:4000",
  "http://52.14.251.189:5000",
];

const envAllowedOrigins = [
  process.env.CORS_ORIGIN,
  process.env.CORS_ORIGINS,
  process.env.FRONTEND_URL,
  process.env.REACT_APP_FRONTEND_URL,
]
  .filter(Boolean)
  .flatMap((origin) => origin.split(","))
  .map((origin) => origin.trim())
  .filter(Boolean);

const allowedOrigins = [
  ...new Set([...defaultAllowedOrigins, ...envAllowedOrigins]),
];

// -------------------------
// CORS Configuration
// -------------------------
// ==========================
// FORCE CORS HEADERS
// ==========================
app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PUT,DELETE,PATCH,OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With, Accept"
  );
  res.setHeader("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// ================================
// Stripe Webhook
// Must run before JSON body parsing so Stripe can verify the raw payload.
// ================================
const stripeController = require("./controllers/shipper/shipperStripeController");

app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  stripeController.stripeWebhook
);

// -------------------------
// Body Parsers
// -------------------------
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// -------------------------
// Session Middleware
// -------------------------
app.use(
  session({
    name: "horse-shipt.sid",
    secret: process.env.SESSION_SECRET || "horse-shipt-secret",
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({
      mongoUrl: process.env.MONGO_URI,
      collectionName: "sessions",
    }),
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: 1000 * 60 * 60 * 24, // 1 day
    },
  })
);

// -------------------------
// Passport
// -------------------------
app.use(passport.initialize());
app.use(passport.session());
require("./config/passport");

// -------------------------
// Upload Directory (Vercel Safe)
// -------------------------
let uploadPath;

if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
  uploadPath = path.join("/tmp", "uploads/profilePictures");
} else {
  uploadPath = path.join(__dirname, "uploads/profilePictures");
}

if (!fs.existsSync(uploadPath)) {
  fs.mkdirSync(uploadPath, { recursive: true });
}

app.use("/uploads/profilePictures", express.static(uploadPath));
app.use("/assets", express.static(path.join(__dirname, "assets")));

// -------------------------
// Routes
// -------------------------
const authRoutes = require("./routes/authRoutes");
const customerRoutes = require("./routes/customer/customerRoutes");
const shipperRoutes = require("./routes/shipper/shipperRoutes");
const shipmentQuestionRoutes = require("./routes/common/shipmentQuestion.routes");

const shipmentTrackingRoutes = require("./routes/common/shipmentTracking.routes");

const adminRoutes = require("./routes/admin/admin.routes");
const adminDashboardRoutes = require("./routes/admin/adminDashboard.routes");
const adminBreedRoutes = require("./routes/admin/breed.routes");
const adminColorRoutes = require("./routes/admin/color.routes");
const adminSexRoutes = require("./routes/admin/sex.routes");
const adminShipperRoutes = require("./routes/admin/adminShipper.routes");
const adminCustomerRoutes = require("./routes/admin/adminCustomer.routes");
const adminShipmentRoutes = require("./routes/admin/adminShipment.routes");
const adminVehicleRoutes = require("./routes/admin/adminVehicleRoutes");
const adminPlatformSettingsRoutes = require("./routes/admin/Payments/admin.platformSettingsRoutes");
const adminPaymentsRoutes = require("./routes/admin/Payments/adminPaymentsRoutes");
const stripeAdminRoutes = require("./routes/admin/Payments/stripeAdminRoutes");
const privacyPolicyRoutes = require("./routes/admin/privacyPolicy.routes");
const termsConditionRoutes = require("./routes/admin/termsCondition.routes");
const adminSocialMediaSettingsRoutes = require("./routes/admin/socialMediaSettings.routes");
const publicSocialMediaSettingsRoutes = require("./routes/common/socialMediaSettings.routes");
const platformStatsRoutes = require("./routes/common/platformStats.routes");
const adminNotificationRoutes = require("./routes/admin/adminNotification.routes");
const adminSupportRoutes = require("./routes/admin/support.routes");

const horseShippingNewsletterRoutes = require("./routes/horseShippingNewsletterRoutes");

// Public / App APIs
app.use("/api/auth", authRoutes);
app.use("/api/customer", customerRoutes);
app.use("/api/shipper", shipperRoutes);
app.use("/api/driver", shipperRoutes);
app.use("/api/questions", shipmentQuestionRoutes);

app.use("/api/tracking", shipmentTrackingRoutes);
app.use("/api/settings/social-media", publicSocialMediaSettingsRoutes);
app.use("/api/platform-stats", platformStatsRoutes);

// Admin APIs
app.use("/api/admin", adminRoutes);
app.use("/api/admin/dashboard", adminDashboardRoutes);
app.use("/api/admin/breeds", adminBreedRoutes);
app.use("/api/admin/colors", adminColorRoutes);
app.use("/api/admin/sexes", adminSexRoutes);
app.use("/api/admin/shippers", adminShipperRoutes);
app.use("/api/admin/customers", adminCustomerRoutes);
app.use("/api/admin/shipments", adminShipmentRoutes);
app.use("/api/admin/vehicles", adminVehicleRoutes);
app.use("/api/admin/platform-settings", adminPlatformSettingsRoutes);
app.use("/api/admin/payments", adminPaymentsRoutes);
app.use("/api/admin/stripe", stripeAdminRoutes);
app.use("/api/admin/privacy-policy", privacyPolicyRoutes);
app.use("/api/admin/terms-condition", termsConditionRoutes);
app.use("/api/admin/horse-newsletter", horseShippingNewsletterRoutes);
app.use("/api/admin/social-media-settings", adminSocialMediaSettingsRoutes);
app.use("/api/admin/notifications", adminNotificationRoutes);
app.use("/api/admin/support", adminSupportRoutes);
const { publicHelpRouter, adminHelpRouter } = require("./routes/common/helpArticle.routes");
app.use("/api/help", publicHelpRouter);
app.use("/api/admin/help", adminHelpRouter);

app.use("/api/horse-newsletter", horseShippingNewsletterRoutes);

app.get("/api/internal/trial-reminders", async (req, res) => {
  if (!process.env.CRON_SECRET ||
      req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ success: false });
  }
  await connectDB();
  await require("./utils/trialReminderService").runTrialReminders();
  res.json({ success: true });
});

// -------------------------
// Health Check
// -------------------------
app.get("/", (req, res) => {
  res.status(200).send("🐎 Horse Shipt Backend API is running...");
});
// -------------------------
// 404 Handler
// -------------------------
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// -------------------------
// Global Error Handler
// -------------------------
app.use((err, req, res, next) => {
  console.error("Global Error:", err.message);

  res.status(err.statusCode || 500).json({
    success: false,
    message: err.message || "Internal Server Error",
  });
});

// =================================================
// HTTP SERVER + SOCKET.IO
// =================================================
const server = http.createServer(app);
const SOCKET_PATH = process.env.SOCKET_PATH || "/socket.io";

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "OPTIONS"],
  },
  transports: ["polling", "websocket"],
  path: SOCKET_PATH,
  maxHttpBufferSize: 10 * 1024 * 1024,
  pingTimeout: 30000,
  pingInterval: 25000,
});

// Vercel may run the WebSocket and REST invocations on different Function
// instances. A shared Socket.IO adapter lets those instances reach the same
// user/chat rooms. Without REDIS_URL, local/AWS development keeps the default
// in-memory adapter.
let ioAdapterReady = Promise.resolve(false);
if (process.env.REDIS_URL) {
  const redisPublisher = createClient({ url: process.env.REDIS_URL });
  const redisSubscriber = redisPublisher.duplicate();

  redisPublisher.on("error", (error) => {
    console.error("[SOCKET REDIS] publisher error:", error.message);
  });
  redisSubscriber.on("error", (error) => {
    console.error("[SOCKET REDIS] subscriber error:", error.message);
  });

  ioAdapterReady = Promise.all([
    redisPublisher.connect(),
    redisSubscriber.connect(),
  ]).then(() => {
    io.adapter(createAdapter(redisPublisher, redisSubscriber));
    console.info("[SOCKET REDIS] shared Socket.IO adapter ready");
    return true;
  }).catch((error) => {
    console.error("[SOCKET REDIS] adapter initialization failed:", error.message);
    return false;
  });
} else if (process.env.VERCEL) {
  console.warn(
    "[SOCKET REDIS] REDIS_URL is missing; Socket.IO rooms are local to each Function instance"
  );
}

io.use((socket, next) => {
  ioAdapterReady.then((adapterReady) => {
    if (process.env.REDIS_URL && !adapterReady) {
      next(new Error("Realtime service is temporarily unavailable."));
      return;
    }
    next();
  });
});

io.engine.on("connection_error", (err) => {
  console.warn("[SOCKET CONNECTION ERROR]", {
    code: err.code,
    message: err.message,
    context: err.context,
  });
});

// Make io accessible
app.set("io", io);
app.set("ioAdapterReady", ioAdapterReady);
require("./utils/adminNotifications").setAdminNotificationIo(io);

// Attach socket logic
require("./sockets/chatSocket")(io);
require("./sockets/realtimeSocket")(io);
require("./sockets/invitationSocket")(io);

// -------------------------
// Start Server
// -------------------------
const PORT = process.env.PORT || 5000;

// AWS and local deployments keep the existing standalone server behavior.
// Vercel uses vercel-entry.js, which exports this HTTP server as a Function
// handler instead of opening a long-lived listener itself.
if (!process.env.VERCEL) {
  server.listen(PORT);
}

module.exports = app;
// Expose the attached HTTP server for the isolated Vercel Function entry point.
module.exports.server = server;
