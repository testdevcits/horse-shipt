require("dotenv").config({ path: ".env" });

const mongoose = require("mongoose");
const connectDB = require("../config/db");
const HorseAdmin = require("../models/admin/Admin");

const required = (name) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};

(async () => {
  try {
    const name = required("ADMIN_NAME");
    const email = required("ADMIN_EMAIL").toLowerCase();
    const password = required("ADMIN_PASSWORD");

    if (password.length < 6) {
      throw new Error("ADMIN_PASSWORD must be at least 6 characters");
    }

    await connectDB();

    const existing = await HorseAdmin.findOne({ email }).select("_id").lean();
    if (existing) {
      throw new Error("An admin with this email already exists");
    }

    const admin = await HorseAdmin.create({
      name,
      email,
      password,
      role: "super-admin",
      isActive: true,
    });

    console.log(`Super-admin created: ${admin.email}`);
  } catch (error) {
    console.error(`Admin seed failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
})();
