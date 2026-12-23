const mongoose = require("mongoose");

const chatRoomSchema = new mongoose.Schema(
  {
    shipment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerShipment",
      default: null,
      index: true,
    },

    participants: [
      {
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          required: true,
          refPath: "participants.role",
        },
        role: {
          type: String,
          enum: ["customer", "shipper", "driver"],
          required: true,
        },
        joinedAt: { type: Date, default: Date.now },
      },
    ],

    lastMessage: {
      type: String,
      default: "",
    },

    lastMessageAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

chatRoomSchema.index({ shipment: 1, "participants.userId": 1 });
chatRoomSchema.index({ shipment: 1, "participants.userId": 1, "participants.role": 1 });

module.exports = mongoose.model("ChatRoom", chatRoomSchema);
