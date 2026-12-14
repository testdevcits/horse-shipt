const { apiResponse } = require("../../responses/api.response");
const mongoose = require("mongoose");
const ShipmentMessage = require("../../models/ShipmentMessage");
const CustomerShipment = require("../../models/customer/CustomerShipment");
const { emitToUser } = require("../../sockets/realtimeSocket");

// ----------------------------------------------------
// Customer Send Message
// ----------------------------------------------------
exports.sendMessage = async (req, res) => {
  try {
    const { shipmentId, message } = req.body;
    const customerId = req.user._id;

    if (!shipmentId || typeof message !== "string" || !message.trim()) {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPMENT_ID_AND_MESSAGE_ARE_REQUIRED,
      });
    }
    if (!mongoose.isValidObjectId(shipmentId)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_SHIPMENT_ID,
      });
    }
    const cleanMessage = message.trim();
    if (cleanMessage.length > 3000) {
      return res.status(400).json({
        success: false,
        message: "Message must be 3000 characters or fewer",
      });
    }

    const shipment = await CustomerShipment.findOne({
      _id: shipmentId,
      customer: customerId,
    }).populate("shipper", "_id name");

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND_2,
      });
    }

    if (!shipment.shipper?._id) {
      return res.status(409).json({
        success: false,
        message: "A shipper must be assigned before sending a shipment message",
      });
    }

    const newMessage = new ShipmentMessage({
      shipment: shipment._id,
      senderType: "customer",
      senderId: customerId,
      customer: customerId,
      shipper: shipment.shipper._id,
      message: cleanMessage,
    });

    await newMessage.save();

    emitToUser(req.app.get("io"), {
      role: "shipper",
      userId: shipment.shipper._id,
      event: "horse_shipt:shipment_message_created",
      payload: newMessage,
      notification: {
        type: "shipment_message",
        title: "New shipment message",
        message: `${req.user.name || "A customer"} sent a shipment message.`,
      },
    });

    return res.status(201).json({
      success: true,
      message: apiResponse.MESSAGE_SENT_SUCCESSFULLY,
      data: newMessage,
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.SERVER_ERROR_WHILE_SENDING_MESSAGE,
    });
  }
};

// ----------------------------------------------------
// Get Messages for a Shipment
// ----------------------------------------------------
exports.getMessages = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const customerId = req.user._id;

    const shipment = await CustomerShipment.findById(shipmentId);
    if (!shipment) {
      return res
        .status(404)
        .json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND_2 });
    }

    if (shipment.customer.toString() !== customerId.toString()) {
      return res.status(403).json({
        success: false,
        message: apiResponse.YOU_ARE_NOT_AUTHORIZED_TO_VIEW_THESE_MESSAGES,
      });
    }

    const messages = await ShipmentMessage.find({ shipment: shipmentId })
      .populate("customer", "name email")
      .populate("shipper", "name email")
      .sort({ createdAt: 1 });

    return res.status(200).json({
      success: true,
      data: messages,
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.SERVER_ERROR_WHILE_FETCHING_MESSAGES,
      error: error.message,
    });
  }
};
