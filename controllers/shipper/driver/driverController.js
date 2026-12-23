const { apiResponse } = require("../../../responses/api.response");
const Driver = require("../../../models/shipper/Driver");
const Shipper = require("../../../models/shipper/shipperModel");
const ShipmentQuote = require("../../../models/shipper/ShipmentQuote");
const ShipperVehicle = require("../../../models/shipper/ShipperVehicle");
const ChatRoom = require("../../../models/chat/chatRoomModel");
const Message = require("../../../models/chat/messageModel");
const { uploadChatMedia } = require("../../chat/chatApiController");
const jwt = require("jsonwebtoken");
const cloudinary = require("../../../utils/cloudinary");
const CustomerShipment = require("../../../models/customer/CustomerShipment");
const sendDeliveryMail = require("../../../utils/sendDeliveryMail");
const platformSettings = require("../../../models/admin/payment/platformSettings");
const ensureDeliveryInvoices = require("../../../utils/invoice/ensureDeliveryInvoices");

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const locationThrottle = new Map();

const hasValidShipmentLocation = (location) =>
  location &&
  Number.isFinite(Number(location.latitude)) &&
  Number.isFinite(Number(location.longitude));

const clearInvalidShipmentLocation = (shipment) => {
  if (
    shipment?.currentLocation &&
    !hasValidShipmentLocation(shipment.currentLocation)
  ) {
    shipment.currentLocation = null;
  }
};

const sendDriverDeliveryError = (res, error) => {
  const isLocationValidation =
    error?.name === "ValidationError" &&
    (error?.errors?.["currentLocation.longitude"] ||
      error?.errors?.["currentLocation.latitude"]);

  return res.status(500).json({
    success: false,
    message: isLocationValidation
      ? "Shipment location data was incomplete. Please try again."
      : error.message,
  });
};

const publicDriver = (driver) => {
  const doc = driver?.toObject ? driver.toObject() : driver;
  if (!doc) return null;
  delete doc.password;
  return doc;
};

const getShipmentGroupRoom = async ({ shipmentId, shipperId, driverId }) => {
  const shipment = await CustomerShipment.findById(shipmentId).select("customer").lean();
  if (!shipment?.customer) return null;
  return ChatRoom.findOne({
    shipment: shipmentId,
    participants: { $all: [
      { $elemMatch: { userId: shipment.customer, role: "customer" } },
      { $elemMatch: { userId: shipperId, role: "shipper" } },
      { $elemMatch: { userId: driverId, role: "driver" } },
    ] },
  }).lean();
};

const ensureDriverRoomParticipant = async ({ roomId, driverId }) => {
  const room = await ChatRoom.findById(roomId).lean();
  if (!room) return null;

  const isParticipant = room.participants.some(
    (participant) =>
      participant.role === "driver" &&
      participant.userId.toString() === driverId.toString()
  );

  if (!isParticipant) return null;

  // Chat membership is the source of truth. A driver may be added to the
  // shipment chat explicitly even when the quote/vehicle assignment fields
  // have not yet synchronized.
  return room;
};

const isDriverChatLocked = async ({ shipment, shipmentId, quote }) => {
  if (["delivered", "completed"].includes(shipment?.status)) return true;
  const acceptedQuote = quote || await ShipmentQuote.findOne({
    shipment: shipmentId || shipment?._id,
    status: "accepted",
  }).select("tripStatus deliveredAt taxInvoices payoutStatus").lean();
  return Boolean(
    acceptedQuote?.tripStatus === "completed" ||
    acceptedQuote?.deliveredAt ||
    acceptedQuote?.taxInvoices?.shipper?.url ||
    acceptedQuote?.taxInvoices?.customer?.url ||
    acceptedQuote?.payoutStatus === "transferred"
  );
};

// ====================================================
// DRIVER LOGIN
// ====================================================
exports.driverLogin = async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const { password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: apiResponse.EMAIL_AND_PASSWORD_ARE_REQUIRED,
        errors: {
          ...(!email ? { email: "Email is required" } : {}),
          ...(!password ? { password: "Password is required" } : {}),
        },
      });
    }

    let driver = await Driver.findOne({ email });
    let selfDriver = false;
    if (!driver) {
      const shipper = await Shipper.findOne({ email });
      if (shipper?.selfDriverEnabled && await shipper.matchPassword(password)) { selfDriver = true; driver = shipper; }
    }
    if (!driver) {
      return res.status(401).json({
        success: false,
        message: apiResponse.INVALID_CREDENTIALS,
      });
    }

    const isMatch = selfDriver ? true : await driver.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: apiResponse.INVALID_CREDENTIALS,
      });
    }

    if (!driver.isActive) {
      return res.status(403).json({
        success: false,
        message: apiResponse.ACCOUNT_IS_DEACTIVATED,
      });
    }

    const token = jwt.sign(
      { id: driver._id, role: "driver", selfDriver },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({
      success: true,
      message: apiResponse.DRIVER_LOGGED_IN_SUCCESSFULLY,
      data: {
        token,
        driver: publicDriver(driver),
      },
      token,
      driver: publicDriver(driver),
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_LOGIN_DRIVER,
      errors: { server: error.message },
    });
  }
};

// ====================================================
// GET DRIVER ASSIGNED SHIPMENTS (FIXED)
// ====================================================
exports.getDriverAssignedShipments = async (req, res) => {
  try {
    const driverId = req.driver._id;

    const shipments = await ShipmentQuote.find({
      $or: [{ assignedDriver: driverId }, { "vehicle.driver": driverId }],
      isCancelled: { $ne: true },
    })
      .populate(
        "shipment",
        "_id shipmentCode pickupLocation deliveryLocation pickupDate deliveryDate pickupDateRange deliveryDateRange numberOfHorses horses currentLocation pickupCoords deliveryCoords status deliveredAt"
      )
      .populate("vehicle", "_id vehicleNumber vehicleType transportType trailerType numberOfStalls stallSize")
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      shipments,
    });
  } catch (error) {
    
    res.status(500).json({ success: false, message: error.message });
  }
};

// ====================================================
// DRIVER ACCEPT SHIPMENT
// ====================================================
exports.acceptShipment = async (req, res) => {
  try {
    const driverId = req.driver._id;
    const { quoteId } = req.body;

    // check already busy
    const busy = await ShipmentQuote.findOne({
      assignedDriver: driverId,
      status: { $in: ["driverAccepted", "inTransit"] },
    });

    if (busy) {
      return res.status(400).json({
        success: false,
        message: apiResponse.YOU_ALREADY_HAVE_AN_ACTIVE_SHIPMENT,
      });
    }

    const quote = await ShipmentQuote.findById(quoteId);

    if (!quote) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    await ShipmentQuote.findByIdAndUpdate(quoteId, {
      assignedDriver: driverId,
      status: "driverAccepted",
    });

    res.json({
      success: true,
      message: apiResponse.SHIPMENT_ACCEPTED_SUCCESSFULLY,
    });
  } catch (error) {
    
    res.status(500).json({ success: false, message: error.message });
  }
};

// ====================================================
// START TRIP (IMPORTANT)
// ====================================================
exports.startTrip = async (req, res) => {
  try {

    const driverId = req.driver._id;
    const { quoteId } = req.body;

    if (!quoteId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.QUOTE_ID_IS_REQUIRED,
      });
    }

    const quote = await ShipmentQuote.findById(quoteId);

    if (!quote) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    if (quote.isCancelled) {
      return res.status(400).json({
        success: false,
        message: "This shipment was cancelled and cannot be started.",
      });
    }

    // ✅ FIX: allow if already started / inTransit
    if (["started", "inTransit"].includes(quote.tripStatus)) {

      return res.json({
        success: true,
        message: apiResponse.TRIP_ALREADY_STARTED,
        trackingEnabled: true,
      });
    }

    if (quote.tripStatus !== "notStarted") {
      return res.status(400).json({
        success: false,
        message: apiResponse.TRIP_CANNOT_BE_STARTED,
      });
    }

    // START TRIP
    quote.tripStatus = "started";
    quote.isTrackingActive = true;
    quote.tripStartedAt = new Date();

    await quote.save();

    if (quote.shipment) {
      await CustomerShipment.findByIdAndUpdate(quote.shipment, {
        status: "picked",
      });
    }

    // VEHICLE UPDATE
    if (quote.vehicle) {
      await ShipperVehicle.findByIdAndUpdate(quote.vehicle, {
        currentShipment: quoteId,
        driverStatus: "BUSY",
      });
    }

    // DRIVER UPDATE
    await Driver.findByIdAndUpdate(driverId, {
      driverStatus: "onTrip",
      isTrackingEnabled: true,
      lastActiveAt: new Date(),
    });

    return res.json({
      success: true,
      message: apiResponse.TRIP_STARTED_SUCCESSFULLY,
      trackingEnabled: true,
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_START_TRIP,
    });
  }
};
// ====================================================
// UPDATE DRIVER LOCATION (LIVE TRACKING CORE)
// ====================================================
exports.updateDriverLocation = async (req, res) => {
  try {

    const driverId = req.driver?._id;
    const { lat, lng, speed = 0, heading = 0 } = req.body;
    const throttleKey = String(req.driver?._id);
    const lastLocationAt = locationThrottle.get(throttleKey) || 0;
    if (Date.now() - lastLocationAt < 10000) {
      return res.status(200).json({ success: true, throttled: true, message: "Location update acknowledged" });
    }
    locationThrottle.set(throttleKey, Date.now());

    // ================= VALIDATION =================
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({
        success: false,
        message: apiResponse.LATITUDE_AND_LONGITUDE_REQUIRED,
      });
    }

    // ================= FIND DRIVER =================
    const isSelfDriver = Boolean(req.driver?.selfDriverEnabled);
    const driver = isSelfDriver ? req.driver : await Driver.findById(driverId);

    if (!driver || !driver.isActive) {
      return res.status(404).json({
        success: false,
        message: apiResponse.DRIVER_NOT_FOUND_OR_INACTIVE,
      });
    }

    // ================= TRACKING CHECK =================
    if (!isSelfDriver && !driver.isTrackingEnabled) {
      return res.status(400).json({
        success: false,
        message: apiResponse.TRACKING_IS_DISABLED_FOR_THIS_DRIVER,
      });
    }

    // ================= FIND ACTIVE SHIPMENT =================
    const activeShipment = await ShipmentQuote.findOne({
      $or: [{ assignedDriver: driverId }, { "vehicle.driver": driverId }],
      tripStatus: { $in: ["started", "inTransit"] },
    });

    // ================= PREPARE LOCATION =================
    const locationPayload = {
      lat,
      lng,
      coordinates: {
        type: "Point",
        coordinates: [lng, lat],
      },
      speed,
      heading,
      updatedAt: new Date(),
    };
    const shipmentLocationPayload = {
      latitude: lat,
      longitude: lng,
      updatedAt: new Date(),
    };

    // ================= UPDATE DRIVER =================
    if (isSelfDriver) {
      await Shipper.findByIdAndUpdate(driverId, { currentLocation: { latitude: lat, longitude: lng, updatedAt: new Date() } });
    } else {
      await Driver.findByIdAndUpdate(driverId, { currentLocation: locationPayload, lastActiveAt: new Date(), driverStatus: activeShipment ? "onTrip" : "available" });
    }

    // ================= UPDATE SHIPMENT =================
    if (activeShipment) {
      activeShipment.currentLocation = locationPayload;
      activeShipment.tripStatus = "inTransit";

      await activeShipment.save();

      if (activeShipment.shipment) {
        await CustomerShipment.findByIdAndUpdate(activeShipment.shipment, {
          status: "in_transit",
          currentLocation: shipmentLocationPayload,
        });
      }
    }

    return res.json({
      success: true,
      message: apiResponse.LOCATION_UPDATED_SUCCESSFULLY,
      location: locationPayload,
      tripActive: !!activeShipment,
    });
  } catch (error) {
    

    return res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_UPDATE_LOCATION,
    });
  }
};

// ====================================================
// COMPLETE SHIPMENT
// ====================================================
exports.completeShipment = async (req, res) => {
  try {
    const driverId = req.driver._id;
    const { quoteId, shipmentId } = req.body;
    const targetId = quoteId || shipmentId;

    let quote = await ShipmentQuote.findById(targetId).populate("shipper");
    if (!quote) {
      quote = await ShipmentQuote.findOne({
        shipment: targetId,
        status: "accepted",
      }).populate("shipper");
    }

    if (!quote) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    const shipment = await CustomerShipment.findById(quote.shipment);
    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    // ================= UPDATE SHIPMENT =================
    shipment.status = "delivered";
    shipment.deliveredAt = shipment.deliveredAt || new Date();
    shipment.deliveryOtpVerified = true;
    shipment.deliveryOtp = null;
    shipment.deliveryOtpExpires = null;
    clearInvalidShipmentLocation(shipment);
    await shipment.save();

    quote.tripStatus = "completed";
    quote.deliveredAt = quote.deliveredAt || shipment.deliveredAt || new Date();
    quote.isTrackingActive = false;

    // ================= FREE VEHICLE =================
    if (quote.vehicle) {
      await ShipperVehicle.findByIdAndUpdate(quote.vehicle, {
        currentShipment: null,
        driverStatus: "AVAILABLE",
      });
    }

    // ================= FREE DRIVER =================
    await Driver.findByIdAndUpdate(driverId, {
      driverStatus: "available",
      isTrackingEnabled: false,
    });

    if (
      quote.paymentStatus === "paid" &&
      quote.payoutStatus !== "transferred" &&
      quote.stripePaymentIntentId
    ) {
      try {
        const paymentIntent = await stripe.paymentIntents.retrieve(
          quote.stripePaymentIntentId
        );
        const charge = await stripe.charges.retrieve(paymentIntent.latest_charge);
        const balanceTx = await stripe.balanceTransactions.retrieve(
          charge.balance_transaction
        );
        const settings = await platformSettings.findOne();
        const grossCents = paymentIntent.amount;
        const stripeFeeCents = balanceTx.fee;
        const netAfterStripeCents = grossCents - stripeFeeCents;
        const platformFee =
          Math.round(
            netAfterStripeCents * ((settings?.platformFeePercent || 0) / 100)
          ) + Math.round((settings?.platformFeeFlat || 0) * 100);
        const shipperCents = netAfterStripeCents - platformFee;

        const transfer = await stripe.transfers.create({
          amount: Math.max(shipperCents, 0),
          currency: balanceTx.currency,
          destination: quote.shipper.stripeAccountId,
          source_transaction: charge.id,
          transfer_group: `quote_${quote._id.toString()}`,
          metadata: {
            quoteId: quote._id.toString(),
            shipmentId: quote.shipment.toString(),
            shipperId: quote.shipper._id.toString(),
          },
        });

        quote.stripeTransferId = transfer.id;
        quote.payoutStatus = "transferred";
        quote.paymentReleasedAt = new Date();
        quote.stripeFee = stripeFeeCents / 100;
        quote.platformFee = platformFee / 100;
        quote.shipperPayoutAmount = Math.max(shipperCents, 0) / 100;
        quote.payoutCurrency = balanceTx.currency?.toUpperCase?.() || "USD";
        quote.balanceInWallet = 0;
        quote.payoutError = "";
      } catch (err) {
        quote.payoutStatus = "pending";
        quote.payoutError = err.message;
      }
    }

    try {
      await ensureDeliveryInvoices({ quote, shipment });
    } catch (invoiceError) {
      
    }

    await quote.save();

    // ================= RESPONSE =================
    return res.json({
      success: true,
      message: apiResponse.SHIPMENT_COMPLETED_SUCCESSFULLY,
      data: {
        quoteId: quote._id,
        deliveredAt: quote.deliveredAt,
      },
    });
  } catch (error) {
    
    return sendDriverDeliveryError(res, error);
  }
};

// ====================================================
// DRIVER DASHBOARD
// ====================================================
exports.getDriverDashboard = async (req, res) => {
  try {
    const driverId = req.driver._id;

    // ================= DRIVER =================
    const driver = req.driver?.selfDriverEnabled
      ? req.driver
      : await Driver.findById(driverId).select(
      "_id name email phone licenseNumber role profileImage driverStatus assignedVehicles isActive"
    );
    if (!driver)
      return res
        .status(404)
        .json({ success: false, message: apiResponse.DRIVER_NOT_FOUND });

    // ================= VEHICLE =================
    const vehicle = await ShipperVehicle.findOne({ driver: driverId })
      .select(
        "_id vehicleNumber vehicleType transportType trailerType numberOfStalls stallSize driverStatus currentShipment notes images"
      )
      .populate(
        "driver",
        "_id name email phone licenseNumber role profileImage driverStatus"
      );

    // ================= ALL SHIPMENTS =================
    let allShipments = await ShipmentQuote.find({
      $or: [
        { assignedDriver: driverId },
        { "vehicle.driver": driverId },
        ...(vehicle?.currentShipment ? [
          { shipment: vehicle.currentShipment },
          { _id: vehicle.currentShipment },
        ] : []),
      ],
      isCancelled: { $ne: true },
    })
      .sort({ updatedAt: -1 })
      .select(
        "_id tripStatus totalPrice paymentStatus pickupTime estimatedArrivalTime transportType stallsRequired notes status isCancelled cancelledAt cancelReason"
      )
      .populate("vehicle", "_id vehicleNumber vehicleType transportType")
      .populate(
        "shipment",
        "_id pickupLocation deliveryLocation pickupDate deliveryDate pickupDateRange deliveryDateRange numberOfHorses horses currentLocation pickupCoords deliveryCoords"
      );

    // ================= ACTIVE SHIPMENT =================
    let activeShipment = await ShipmentQuote.findOne({
      $or: [
        { assignedDriver: driverId },
        { "vehicle.driver": driverId },
        ...(vehicle?.currentShipment ? [
          { shipment: vehicle.currentShipment },
          { _id: vehicle.currentShipment },
        ] : []),
      ],
      isCancelled: { $ne: true },
      // An assigned quote may use different trip-status labels (for example
      // `not_started` vs `notStarted`). Assignment is the source of truth here;
      // only cancelled/completed shipments should be excluded.
      status: { $nin: ["completed", "cancelled"] },
    })
      .select(
        "_id tripStatus totalPrice paymentStatus pickupTime estimatedArrivalTime transportType stallsRequired notes status isCancelled cancelledAt cancelReason"
      )
      .populate("vehicle", "_id vehicleNumber vehicleType transportType")
      .populate(
        "shipment",
        "_id pickupLocation deliveryLocation pickupDate deliveryDate pickupDateRange deliveryDateRange numberOfHorses horses currentLocation pickupCoords deliveryCoords"
      );

    // ================= MAP-FRIENDLY FORMAT =================
    const mapCoords = (shipment) => {
      if (!shipment?.shipment) return null;
      const { shipment: sh } = shipment;
      return {
        ...shipment._doc,
        shipment: {
          ...sh._doc,
          pickupLat: sh.pickupCoords?.latitude || null,
          pickupLng: sh.pickupCoords?.longitude || null,
          deliveryLat: sh.deliveryCoords?.latitude || null,
          deliveryLng: sh.deliveryCoords?.longitude || null,
        },
      };
    };

    allShipments = allShipments.map(mapCoords);
    const lastCancelledQuoteId = allShipments
      .filter((quote) => quote.isCancelled)
      .sort(
        (a, b) =>
          new Date(b.cancelledAt || b.updatedAt || 0) -
          new Date(a.cancelledAt || a.updatedAt || 0)
      )[0]?._id?.toString();
    allShipments = allShipments.map((quote) => ({
      ...quote,
      isLatestCancelledAssignment:
        Boolean(quote.isCancelled) && quote._id?.toString() === lastCancelledQuoteId,
    }));
    activeShipment = mapCoords(activeShipment);

    return res.json({
      success: true,
      driver,
      vehicle,
      shipment: activeShipment || null,
      allShipments,
    });
  } catch (error) {
    
    res.status(500).json({ success: false, message: error.message });
  }
};

// ====================================================
// DRIVER CHAT LIST
// ====================================================
exports.getDriverChatShipments = async (req, res) => {
  try {
    const driverId = req.driver._id;
    const rooms = await ChatRoom.find({
      shipment: { $ne: null },
      participants: { $elemMatch: { userId: driverId, role: "driver" } },
    })
      .populate("shipment", "_id shipmentCode pickupLocation deliveryLocation status pickupDate deliveryDate deliveredAt")
      .sort({ updatedAt: -1 })
      .lean();

    const chats = (await Promise.all(rooms
      .filter((room) => room.shipment)
      .map(async (room) => {
        const shipperParticipant = room.participants.find((participant) => participant.role === "shipper");
        const shipper = shipperParticipant
          ? await Shipper.findById(shipperParticipant.userId).select("_id name email profileImage profilePicture isLogin").lean()
          : null;
        const quote = shipper
          ? await ShipmentQuote.findOne({ shipment: room.shipment._id, shipper: shipper._id, status: "accepted", isCancelled: { $ne: true } }).lean()
          : null;
        if (!shipper) return null;
        return {
          _id: shipper._id,
          name: shipper.name || "Shipper",
          email: shipper.email,
          profileImage: shipper.profileImage,
          profilePicture: shipper.profilePicture,
          isOnline: Boolean(shipper.isLogin),
          shipmentId: room.shipment._id,
          quoteId: quote?._id,
          shipmentCode: room.shipment.shipmentCode,
          chatTitle: `${room.shipment.shipmentCode || "Shipment"} - ${room.shipment.pickupLocation || "Pickup"} to ${room.shipment.deliveryLocation || "Delivery"}`,
          pickupLocation: room.shipment.pickupLocation,
          deliveryLocation: room.shipment.deliveryLocation,
          status: quote?.tripStatus || room.shipment.status,
          isChatLocked: await isDriverChatLocked({ shipment: room.shipment, quote }),
        };
      }))).filter(Boolean);

    return res.status(200).json({ success: true, chats });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to load driver chats",
    });
  }
};

// ====================================================
// DRIVER OPEN CHAT ROOM
// ====================================================
exports.getOrCreateDriverChatRoom = async (req, res) => {
  try {
    const driverId = req.driver._id;
    const { shipmentId } = req.body;

    if (!shipmentId) {
      return res.status(400).json({
        success: false,
        message: "shipmentId is required",
      });
    }

    const roomParticipant = await ChatRoom.findOne({
      shipment: shipmentId,
      participants: { $elemMatch: { userId: driverId, role: "driver" } },
    }).lean();
    const shipperParticipant = roomParticipant?.participants?.find((participant) => participant.role === "shipper");
    const quote = shipperParticipant
      ? await ShipmentQuote.findOne({ shipment: shipmentId, shipper: shipperParticipant.userId, status: "accepted", isCancelled: { $ne: true } })
          .populate("shipment", "_id shipmentCode pickupLocation deliveryLocation status")
          .populate("shipper", "_id name email profileImage profilePicture isLogin")
      : null;

    if (!quote || !quote.shipper || !quote.shipment) {
      return res.status(404).json({
        success: false,
        message: "Assigned shipment chat not found",
      });
    }

    const room = await getShipmentGroupRoom({
      shipmentId: quote.shipment._id,
      shipperId: quote.shipper._id,
      driverId,
    });

    if (!room) {
      return res.status(403).json({ success: false, message: "Shipment chat is not available for this driver." });
    }

    return res.status(200).json({
      success: true,
      room,
      roomId: room._id,
      shipper: quote.shipper,
      shipment: quote.shipment,
      isChatLocked: await isDriverChatLocked({ shipment: quote.shipment, quote }),
    });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to open driver chat",
    });
  }
};

// ====================================================
// DRIVER CHAT MESSAGES
// ====================================================
exports.getDriverRoomMessages = async (req, res) => {
  try {
    const room = await ensureDriverRoomParticipant({
      roomId: req.params.roomId,
      driverId: req.driver._id,
    });

    if (!room) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view this chat",
      });
    }

    const driverParticipant = room.participants.find(
      (participant) => participant.role === "driver" && participant.userId.toString() === req.driver._id.toString()
    );
    const messages = await Message.find({
      chatRoom: req.params.roomId,
      createdAt: { $gte: driverParticipant?.joinedAt || new Date() },
    }).sort({
      createdAt: 1,
    });

    const enrichedMessages = await Promise.all(messages.map(async (message) => {
      const Model = message.senderRole === "driver" ? Driver : message.senderRole === "shipper" ? Shipper : require("../../models/customer/customerModel");
      const sender = await Model.findById(message.senderId).select("name firstName lastName profileImage profilePicture photo").lean();
      return { ...message.toObject(), senderName: sender?.name || [sender?.firstName, sender?.lastName].filter(Boolean).join(" ") || (message.senderRole === "customer" ? "Customer" : message.senderRole === "shipper" ? "Shipper" : "Driver"), senderImage: sender?.profileImage || sender?.profilePicture || sender?.photo || null };
    }));
    return res.status(200).json({ success: true, messages: enrichedMessages });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: "Failed to load messages",
    });
  }
};

// ====================================================
// DRIVER SEND CHAT MESSAGE
// ====================================================
exports.sendDriverRoomMessage = async (req, res) => {
  try {
    const driverId = req.driver._id;
    const messageText = String(req.body.message || "").trim();

    if (!messageText && !req.file) {
      return res.status(400).json({
        success: false,
        message: "Message is required",
      });
    }

    const room = await ensureDriverRoomParticipant({
      roomId: req.params.roomId,
      driverId,
    });

    if (!room) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to send messages in this chat",
      });
    }

    if (await isDriverChatLocked({ shipmentId: room.shipment })) {
      return res.status(403).json({
        success: false,
        message: "Chat is locked after shipment completion.",
      });
    }

    const driverParticipant = room.participants.find(
      (participant) => participant.role === "driver" && participant.userId.toString() === driverId.toString()
    );
    if (driverParticipant?.joinedAt && new Date() < new Date(driverParticipant.joinedAt)) {
      return res.status(403).json({ success: false, message: "Chat access has not started yet." });
    }

    const mediaItem = req.file ? await uploadChatMedia(req.file) : null;
    const chatMessage = await Message.create({
      chatRoom: req.params.roomId,
      senderId: driverId,
      senderRole: "driver",
      message: messageText,
      media: mediaItem ? [mediaItem] : [],
    });

    await ChatRoom.findByIdAndUpdate(req.params.roomId, {
      lastMessage: messageText,
      lastMessageAt: new Date(),
    });

    const io = req.app.get("io");
    if (io) io.to(req.params.roomId).emit("receiveMessage", chatMessage);

    return res.status(201).json({
      success: true,
      message: "Message sent successfully",
      data: chatMessage,
    });
  } catch (error) {
    
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to send message",
    });
  }
};
// ====================================================
// UPDATE DRIVER PROFILE IMAGE
// ====================================================
exports.updateDriverProfileImage = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: apiResponse.IMAGE_IS_REQUIRED,
      });
    }
    if (!req.file.mimetype?.startsWith("image/")) {
      return res.status(400).json({
        success: false,
        message: "Only image files are allowed",
      });
    }
    if (req.file.size > 5 * 1024 * 1024) {
      return res.status(400).json({
        success: false,
        message: "Image must be smaller than 5 MB",
      });
    }

    const driver = await Driver.findById(req.driver._id);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: apiResponse.DRIVER_NOT_FOUND,
      });
    }

    const uploadedImage = await cloudinary.uploader.upload(req.file.path, {
      folder: "driversImg",
      resource_type: "image",
    });
    const oldPublicId = driver.profileImage?.public_id;
    driver.profileImage = {
      url: uploadedImage.secure_url,
      public_id: uploadedImage.public_id,
    };
    await driver.save();

    if (oldPublicId && oldPublicId !== uploadedImage.public_id) {
      await cloudinary.uploader.destroy(oldPublicId);
    }

    res.json({
      success: true,
      message: apiResponse.PROFILE_IMAGE_UPDATED,
      driver: publicDriver(driver),
      profileImage: driver.profileImage,
    });
  } catch (error) {
    
    res.status(500).json({ success: false, message: error.message });
  }
};

// ====================================================
// DELETE DRIVER PROFILE IMAGE
// ====================================================
exports.deleteDriverProfileImage = async (req, res) => {
  try {
    const driver = await Driver.findById(req.driver._id);
    if (!driver) {
      return res.status(404).json({
        success: false,
        message: apiResponse.DRIVER_NOT_FOUND,
      });
    }
    const oldPublicId = driver.profileImage?.public_id;
    driver.profileImage = { url: null, public_id: null };
    await driver.save();
    if (oldPublicId) await cloudinary.uploader.destroy(oldPublicId);

    res.json({
      success: true,
      message: apiResponse.PROFILE_IMAGE_REMOVED,
      driver: publicDriver(driver),
    });
  } catch (error) {
    
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.driverSendDeliveryOtp = async (req, res) => {
  try {
    const { shipmentId } = req.params;

    // ---------------- GET SHIPMENT ----------------
    const shipment = await CustomerShipment.findById(shipmentId).populate(
      "customer"
    );

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    // ---------------- GET ACCEPTED QUOTE ----------------
    const quote = await ShipmentQuote.findOne({
      shipment: shipmentId,
      status: "accepted",
    }).populate({
      path: "vehicle",
      populate: {
        path: "driver",
      },
    });

    if (!quote) {
      return res.status(404).json({
        success: false,
        message: apiResponse.ACCEPTED_QUOTE_NOT_FOUND,
      });
    }

    const loggedDriverId = req.driver?._id;

    // ---------------- DRIVER CHECK ----------------
    const assignedDriverId = quote.assignedDriver || quote.vehicle?.driver?._id;

    if (
      !assignedDriverId ||
      assignedDriverId.toString() !== loggedDriverId.toString()
    ) {
      return res.status(403).json({
        success: false,
        message: apiResponse.UNAUTHORIZED_DRIVER,
      });
    }

    // ---------------- DELIVERY STATUS CHECK ----------------
    if (shipment.status === "delivered" || shipment.deliveryOtpVerified) {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPMENT_ALREADY_DELIVERED,
      });
    }

    // ---------------- GENERATE OTP ----------------
    const otp = Math.floor(100000 + Math.random() * 900000);

    clearInvalidShipmentLocation(shipment);
    shipment.deliveryOtp = otp.toString();
    shipment.deliveryOtpExpires = new Date(Date.now() + 10 * 60 * 1000);

    await shipment.save();

    // ---------------- EMAIL ----------------
    const subject = "Shipment Delivery OTP";

    const message = `
Hello ${shipment.customer?.name || ""},

Your shipment has arrived.

OTP: ${otp}

This OTP will expire in 10 minutes.

HorseShipt Team
`;

    await sendDeliveryMail(shipment.customer?.email, subject, message);

    return res.status(200).json({
      success: true,
      message: apiResponse.DRIVER_SENT_DELIVERY_OTP,
    });
  } catch (error) {
    
    return sendDriverDeliveryError(res, error);
  }
};

exports.driverVerifyDeliveryOtp = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const { otp } = req.body;

    // ---------------- GET SHIPMENT ----------------
    const shipment = await CustomerShipment.findById(shipmentId);

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    const loggedDriverId = req.driver?._id?.toString();

    // ---------------- GET QUOTE ----------------
    const quote = await ShipmentQuote.findOne({
      shipment: shipmentId,
      status: "accepted",
    }).populate("shipper");

    if (!quote) {
      return res.status(404).json({
        success: false,
        message: apiResponse.ACCEPTED_QUOTE_NOT_FOUND,
      });
    }

    const assignedDriverId = quote.assignedDriver?.toString();

    if (!assignedDriverId || assignedDriverId !== loggedDriverId) {
      return res.status(403).json({
        success: false,
        message: apiResponse.UNAUTHORIZED_DRIVER,
      });
    }

    // ---------------- VALIDATION ----------------
    if (shipment.deliveryOtpVerified) {
      return res.status(400).json({
        success: false,
        message: apiResponse.ALREADY_DELIVERED,
      });
    }

    if (!otp || shipment.deliveryOtp !== String(otp)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_OTP,
      });
    }

    if (
      !shipment.deliveryOtpExpires ||
      shipment.deliveryOtpExpires < new Date()
    ) {
      return res.status(400).json({
        success: false,
        message: apiResponse.OTP_EXPIRED,
      });
    }

    if (quote.paymentStatus !== "paid") {
      return res.status(400).json({
        success: false,
        message: apiResponse.PAYMENT_NOT_COMPLETED_YET,
      });
    }

    // ================= MARK DELIVERY FIRST =================
    shipment.status = "delivered";
    shipment.deliveredAt = new Date();
    shipment.deliveryOtpVerified = true;
    shipment.deliveryOtp = null;
    shipment.deliveryOtpExpires = null;
    clearInvalidShipmentLocation(shipment);

    await shipment.save();

    // ================= FREE VEHICLE =================
    if (quote.vehicle) {

      const vehicle = await ShipperVehicle.findById(quote.vehicle);

      if (vehicle) {

        vehicle.currentShipment = null;
        vehicle.driverStatus = "AVAILABLE";

        await vehicle.save();
      } else {
      }
    }

    // ================= FREE DRIVER =================
    if (quote.assignedDriver) {

      const driver = await Driver.findById(quote.assignedDriver);

      if (driver) {
        driver.driverStatus = "available";
        await driver.save();
      } else {
      }
    }

    // ================= PAYOUT (NON-BLOCKING) =================
    try {

      const paymentIntent = await stripe.paymentIntents.retrieve(
        quote.stripePaymentIntentId
      );

      const charge = await stripe.charges.retrieve(paymentIntent.latest_charge);

      const balanceTx = await stripe.balanceTransactions.retrieve(
        charge.balance_transaction
      );

      const grossCents = paymentIntent.amount;
      const stripeFeeCents = balanceTx.fee;
      const netAfterStripeCents = grossCents - stripeFeeCents;

      const settings = await platformSettings.findOne();

      const platformPercent = settings?.platformFeePercent || 0;
      const platformFlat = settings?.platformFeeFlat || 0;

      const platformFee =
        Math.round(netAfterStripeCents * (platformPercent / 100)) +
        Math.round(platformFlat * 100);

      const shipperCents = netAfterStripeCents - platformFee;

      const transfer = await stripe.transfers.create({
        amount: Math.max(shipperCents, 0),
        currency: balanceTx.currency,
        destination: quote.shipper.stripeAccountId,
        source_transaction: charge.id,
        transfer_group: `quote_${quote._id.toString()}`,
        metadata: {
          quoteId: quote._id.toString(),
          shipmentId: quote.shipment.toString(),
          shipperId: quote.shipper._id.toString(),
        },
      });

      quote.stripeTransferId = transfer.id;
      quote.payoutStatus = "transferred";
      quote.paymentReleasedAt = new Date();
      quote.stripeFee = stripeFeeCents / 100;
      quote.platformFee = platformFee / 100;
      quote.shipperPayoutAmount = Math.max(shipperCents, 0) / 100;
      quote.payoutCurrency = balanceTx.currency?.toUpperCase?.() || "USD";
      quote.balanceInWallet = 0;
      quote.payoutError = "";
    } catch (err) {

      quote.payoutStatus = "pending";
      quote.payoutError = err.message;
    }

    // ================= FINAL QUOTE =================
    quote.tripStatus = "completed";
    quote.deliveredAt = quote.deliveredAt || shipment.deliveredAt;
    quote.isTrackingActive = false;

    try {
      await ensureDeliveryInvoices({ quote, shipment });
    } catch (invoiceError) {
      
    }

    await quote.save();

    return res.json({
      success: true,
      message: apiResponse.DRIVER_VERIFIED_DELIVERY_VEHICLE_FREED,
    });
  } catch (error) {
    

    return sendDriverDeliveryError(res, error);
  }
};
