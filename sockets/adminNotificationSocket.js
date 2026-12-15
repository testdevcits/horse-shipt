const jwt = require("jsonwebtoken");
const HorseAdmin = require("../models/admin/Admin");
const { hasAdminPermission } = require("../middleware/admin/permissionMiddleware");
const getSnapshot = require("../utils/adminNotificationSnapshot");
const { getNotifications } = require("../controllers/admin/adminNotification.controller");

module.exports = (io) => {
  io.on("connection", (socket) => {
    // Authenticate on each read so revoked/expired sessions cannot keep reading.
    const authenticate = async () => {
      let decoded;
      try {
        decoded = jwt.verify(socket.handshake.auth?.token, process.env.JWT_SECRET);
      } catch {
        throw Object.assign(new Error("Unauthorized"), { status: 401 });
      }
      const admin = await HorseAdmin.findById(decoded.id).select("role isActive permissions").lean();
      if (!admin?.isActive || !["admin", "super-admin"].includes(admin.role)) {
        throw Object.assign(new Error("Unauthorized"), { status: 401 });
      }
      return { id: admin._id, role: admin.role, permissions: admin.permissions || [] };
    };
    socket.on("horse_shipt:join_admin_room", async () => {
      try {
        await authenticate();
        socket.join("horse_shipt:admin");
      } catch {
        socket.leave("horse_shipt:admin");
      }
    });
    socket.on("horse_shipt:admin_notification_snapshot", async (_params, ack) => {
      if (typeof ack !== "function") return;
      try {
        const admin = await authenticate();
        await socket.join("horse_shipt:admin");
        ack(await getSnapshot(admin));
      } catch (error) {
        if (error.status === 401) socket.leave("horse_shipt:admin");
        ack({ success: false, status: error.status || 500, message: "Unable to load notifications" });
      }
    });
    socket.on("horse_shipt:admin_notifications_list", async (params, ack) => {
      if (typeof ack !== "function") return;
      try {
        const admin = await authenticate();
        if (!hasAdminPermission(admin, "notifications:list")) {
          ack({ success: false, status: 403, message: "Permission denied" });
          return;
        }
        const response = {
          statusCode: 200,
          status(code) { this.statusCode = code; return this; },
          json(body) { ack({ ...body, status: this.statusCode }); },
        };
        await getNotifications({ admin, query: params || {} }, response);
      } catch (error) {
        if (error.status === 401) socket.leave("horse_shipt:admin");
        ack({ success: false, status: error.status || 500, message: "Unable to load notifications" });
      }
    });
  });
};
