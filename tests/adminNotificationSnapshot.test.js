const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

test("header snapshot is scoped to one admin, uses bounded lean reads and skips filter discovery", async () => {
  const queries = [];
  let limit;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../utils/adminNotificationSnapshot"), "utf8"), {
    module,
    require: (key) => key.includes("AdminSettings") ? {
      findOne: () => ({ select: () => ({ lean: async () => ({ notifications: { inApp: true } }) }) }),
    } : {
      find: (query) => {
        queries.push(query);
        return { sort: () => ({ limit: (value) => { limit = value; return { select: () => ({ lean: async () => [{ _id: "notification1" }] }) }; } }) };
      },
      countDocuments: async (query) => { queries.push(query); return query.read === false ? 2 : 5; },
      distinct: () => { throw new Error("Header must not request filter options"); },
    },
  });
  const result = await module.exports({ id: "admin1", role: "admin" });
  assert.equal(limit, 5);
  assert.equal(result.summary.unread, 2);
  assert.equal(result.summary.total, 5);
  for (const query of queries) { assert.equal(query.user, "admin1"); assert.equal(query.role, "admin"); }
});

test("admin socket rejects forged identities and checks list permissions", async () => {
  const handlers = {};
  let joined = false, listReads = 0;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../sockets/adminNotificationSocket"), "utf8"), {
    module, process: { env: { JWT_SECRET: "test" } },
    require: (key) => {
      if (key === "jsonwebtoken") return { verify: (token) => { if (token !== "valid") throw new Error(); return { id: "admin1" }; } };
      if (key.includes("models/admin/Admin")) return { findById: () => ({ select: () => ({ lean: async () => ({ _id: "admin1", role: "admin", isActive: true, permissions: [] }) }) }) };
      if (key.includes("permissionMiddleware")) return { hasAdminPermission: () => false };
      if (key.includes("Snapshot")) return async (admin) => ({ success: true, user: admin.id });
      if (key.includes("controller")) return { getNotifications: async () => { listReads++; } };
      throw new Error(key);
    },
  });
  const socket = { handshake: { auth: { token: "forged", role: "super-admin", userId: "other" } },
    on: (event, handler) => { handlers[event] = handler; },
    join: () => { joined = true; }, leave: () => { joined = false; },
  };
  module.exports({ on: (_event, handler) => handler(socket) });
  await handlers["horse_shipt:join_admin_room"]();
  assert.equal(joined, false);
  let reply;
  await handlers["horse_shipt:admin_notification_snapshot"]({}, (payload) => { reply = payload; });
  assert.equal(reply.status, 401);
  socket.handshake.auth.token = "valid";
  await handlers["horse_shipt:admin_notification_snapshot"]({}, (payload) => { reply = payload; });
  assert.equal(reply.user, "admin1");
  assert.equal(joined, true);
  await handlers["horse_shipt:admin_notifications_list"]({}, (payload) => { reply = payload; });
  assert.equal(reply.status, 403);
  assert.equal(listReads, 0);
});
