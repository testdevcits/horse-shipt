const mongoose = require("mongoose");

// ---------------- Location Schema ----------------
const locationSchema = new mongoose.Schema({
  latitude: { type: Number, required: true },
  longitude: { type: Number, required: true },
  updatedAt: { type: Date, default: Date.now },
});

// ---------------- Chronological Notes Schema ----------------
const noteLogSchema = new mongoose.Schema(
  {
    note: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "Customer" },
    userRole: { type: String, default: "customer" },
    userName: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

// ---------------- Horse Snapshot Schema ----------------
const horseSchema = new mongoose.Schema(
  {
    registeredName: { type: String, required: true },
    barnName: { type: String, default: "" },

    breed: { type: String, required: true },
    otherBreed: {
      type: String,
      default: "",
      validate: {
        validator: function (value) {
          if (this.breed === "Other Breed") {
            return value && value.trim().length > 0;
          }
          return true;
        },
        message: "Other breed is required when 'Other Breed' is selected",
      },
    },

    sex: {
      type: String,
      enum: ["Stallion", "Gelding", "Mare", "Colt", "Filly"],
      required: true,
    },

    colour: { type: String, default: "" },
    age: { type: Number, default: null },

    requestedStallSize: {
      type: String,
      enum: ["Box", "1/2 Box", "Single Stall"],
      required: true,
    },

    photo: {
      url: { type: String, default: null },
      public_id: { type: String, default: null },
    },

    documents: {
      coggins: {
        url: { type: String, default: null },
        public_id: { type: String, default: null },
      },
      healthCertificate: {
        url: { type: String, default: null },
        public_id: { type: String, default: null },
      },
      other: {
        url: { type: String, default: null },
        public_id: { type: String, default: null },
      },
    },

    generalInfo: { type: String, default: "" },
    notes: { type: String, default: "" },
    notesLog: { type: [noteLogSchema], default: [] },
  },
  { _id: false }
);

// ---------------- Shipment Schema ----------------
const shipmentSchema = new mongoose.Schema(
  {
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },

    shipper: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shipper",
      default: null,
    },

    // Optional targeted quote invitations. Empty means the existing public
    // shipment flow remains unchanged.
    invitedShippers: [{
      shipper: { type: mongoose.Schema.Types.ObjectId, ref: "Shipper" },
      status: { type: String, enum: ["pending", "removed", "quote_submitted", "accepted"], default: "pending" },
      invitedAt: { type: Date, default: Date.now },
      removedAt: { type: Date, default: null },
    }],

    shipmentCode: {
      type: String,
      unique: true,
      index: true,
    },

    publish: { type: Boolean, default: false },
    publishedAt: { type: Date, default: null },

    status: {
      type: String,
      enum: [
        "pending",
        "assigned",
        "picked",
        "in_transit",
        "delivered",
        "cancelled",
        "open_for_offers",
      ],
      default: "pending",
    },

    // ---------------- Pickup ----------------
    pickupLocation: { type: String, required: true },

    pickupCoords: {
      latitude: { type: Number, required: true },
      longitude: { type: Number, required: true },
    },

    pickupTimeOption: { type: String, required: true },

    pickupDateRange: {
      start: { type: Date, required: true },
      end: { type: Date, required: true },
    },
    // ---------------- Delivery ----------------
    deliveryLocation: { type: String, required: true },

    deliveryCoords: {
      latitude: { type: Number, required: true },
      longitude: { type: Number, required: true },
    },

    deliveryTimeOption: { type: String, required: true },
    deliveryDateRange: {
      start: { type: Date, required: true },
      end: { type: Date, required: true },
    },
    // ---------------- Horses ----------------
    numberOfHorses: {
      type: Number,
      required: true,
      min: 1,
    },

    horses: {
      type: [horseSchema],
      validate: {
        validator: function (value) {
          return value.length === this.numberOfHorses;
        },
        message: "Number of horses must match horse details provided",
      },
    },

    additionalInfo: { type: String, default: "" },
    additionalInfoLog: { type: [noteLogSchema], default: [] },

    // ---------------- Live Tracking ----------------
    currentLocation: { type: locationSchema, default: null },
    locationHistory: { type: [locationSchema], default: [] },

    // ---------------- DELIVERY OTP ----------------
    deliveryOtp: {
      type: String,
      default: null,
    },

    deliveryOtpExpires: {
      type: Date,
      default: null,
    },

    deliveryOtpVerified: {
      type: Boolean,
      default: false,
    },

    deliveredAt: {
      type: Date,
      default: null,
    },

    // ---------------- Recipient Invite ----------------
    recipientEmail: {
      type: String,
      default: null,
    },

    recipientUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },

    recipientInviteSent: {
      type: Boolean,
      default: false,
    },
    inviteToken: {
      type: String,
      default: null,
    },
    inviteTokenExpiry: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// ---------------- INDEXES ----------------

// Fast search for shipper shipments
shipmentSchema.index({ shipper: 1, pickupDate: 1 });

// For marketplace filtering
shipmentSchema.index({ publish: 1, status: 1 });
// Supports the shipper available-shipments page's filtered, newest-first query.
shipmentSchema.index({ publish: 1, status: 1, publishedAt: -1 });

// ---------------- PRE-SAVE HOOK ----------------
shipmentSchema.pre("save", function (next) {
  try {
    if (this.isModified("publish") && this.publish && !this.publishedAt) {
      this.publishedAt = new Date();
    }
    next();
  } catch (err) {
    next(err);
  }
});

shipmentSchema.index({ createdAt: -1 });
// Dashboard customer list: newest shipments for one customer.
shipmentSchema.index({ customer: 1, createdAt: -1 });

module.exports = mongoose.model("CustomerShipment", shipmentSchema);
