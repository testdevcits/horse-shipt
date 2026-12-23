const { traceChatRequest } = require("../../utils/chatDiagnostics");
const { apiResponse } = require("../../responses/api.response");
const sharp = require("sharp");
const streamifier = require("streamifier");
const ChatRoom = require("../../models/chat/chatRoomModel");
const Message = require("../../models/chat/messageModel");
const CustomerShipment = require("../../models/customer/CustomerShipment");
const ShipmentQuote = require("../../models/shipper/ShipmentQuote");
const Driver = require("../../models/shipper/Driver");
const Shipper = require("../../models/shipper/shipperModel");
const cloudinary = require("../../utils/cloudinary");
const { getOrCreateChatRoom } = require("./chatController");
const { emitToUser } = require("../../sockets/realtimeSocket");
const { notifyChatReceiver } = require("../../utils/chatNotificationService");

const CHAT_ALLOWED_STATUSES = [
  "open_for_offers",
  "assigned",
  "picked",
  "in_transit",
  "delivered",
  "completed",
];
const MESSAGE_MUTATION_WINDOW_MS = 60 * 1000;

const inferRole = (req) => {
  if (req.user?.role) return req.user.role;
  if (req.originalUrl?.includes("/shipper/")) return "shipper";
  return "customer";
};

const getParticipantIds = (req) => {
  const role = inferRole(req);
  const userId = req.user?._id;
  const shipmentId =
    req.body.shipmentId || req.query.shipmentId || req.params.shipmentId;
  const customerId =
    role === "customer" ? userId : req.body.customerId || req.query.customerId;
  const shipperId =
    role === "shipper" ? userId : req.body.shipperId || req.query.shipperId;

  return { role, userId, shipmentId, customerId, shipperId };
};

const ensureRoomParticipant = async ({ roomId, userId, role }) => {
  const room = await ChatRoom.findById(roomId).lean();
  if (!room) return null;

  const isParticipant = room.participants.some(
    (participant) =>
      participant.userId.toString() === userId.toString() &&
      participant.role === role
  );

  return isParticipant ? room : null;
};

const getRoomParticipantId = (room, role) =>
  room?.participants?.find((participant) => participant.role === role)?.userId;

const getRelatedRoomIds = async (room) => {
  if (!room?.shipment) return [room._id];

  const customerId = getRoomParticipantId(room, "customer");
  const shipperId = getRoomParticipantId(room, "shipper");
  if (!customerId || !shipperId) return [room._id];

  const relatedRooms = await ChatRoom.find({
    shipment: room.shipment,
    participants: {
      $all: [
        { $elemMatch: { userId: customerId, role: "customer" } },
        { $elemMatch: { userId: shipperId, role: "shipper" } },
      ],
    },
  })
    .select("_id")
    .lean();

  return [...new Set([room._id.toString(), ...relatedRooms.map((item) => item._id.toString())])];
};

const getDriverJoinTime = (room, userId, role) => {
  if (role !== "driver") return null;
  const participant = room?.participants?.find(
    (item) => item.role === "driver" && item.userId.toString() === userId.toString()
  );
  return participant?.joinedAt ? new Date(participant.joinedAt) : null;
};

const isShipmentChatLocked = async (shipment) => {
  if (["delivered", "completed"].includes(shipment?.status)) return true;

  const quote = await ShipmentQuote.findOne({
    shipment: shipment?._id,
    status: "accepted",
  })
    .select("tripStatus deliveredAt taxInvoices payoutStatus")
    .lean();

  return Boolean(
    quote?.tripStatus === "completed" ||
      quote?.deliveredAt ||
      quote?.taxInvoices?.shipper?.url ||
      quote?.taxInvoices?.customer?.url ||
      quote?.payoutStatus === "transferred"
  );
};

const findEligibleQuote = async ({ shipmentId, shipperId }) => {
  if (!shipmentId || !shipperId) return null;

  return ShipmentQuote.findOne({
    shipment: shipmentId,
    shipper: shipperId,
    status: "accepted",
    isCancelled: { $ne: true },
  })
    .select("_id status shipper")
    .lean();
};

const getChatShipment = async ({
  shipmentId,
  userId,
  role,
  requestedShipperId,
}) => {
  if (!shipmentId) {
    const error = new Error("shipmentId is required to open chat.");
    error.statusCode = 400;
    throw error;
  }

  const shipment = await CustomerShipment.findById(shipmentId)
    .populate("customer", "_id name email profileImage profilePicture isLogin")
    .populate("shipper", "_id name email profileImage profilePicture isLogin");

  if (!shipment) {
    const error = new Error("Shipment not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!shipment.customer || !CHAT_ALLOWED_STATUSES.includes(shipment.status)) {
    const error = new Error(
      shipment?.status === "delivered"
        ? "Chat is locked after shipment completion."
        : "Chat is available only after a shipper has sent a quote."
    );
    error.statusCode = 403;
    throw error;
  }
  const isChatLocked = await isShipmentChatLocked(shipment);

  const customerId = shipment.customer?._id || shipment.customer;
  const shipperId = shipment.shipper?._id || shipment.shipper || requestedShipperId;
  const eligibleQuote = await findEligibleQuote({ shipmentId, shipperId });

  const driverRoom = role === "driver"
    ? await ChatRoom.findOne({ shipment: shipmentId, participants: { $elemMatch: { userId, role: "driver" } } }).select("_id").lean()
    : null;

  if (!shipment.shipper && !eligibleQuote) {
    const error = new Error("Chat is available only after this shipper has sent a quote.");
    error.statusCode = 403;
    throw error;
  }

  const allowed =
    (role === "customer" && customerId?.toString() === userId.toString()) ||
    (role === "shipper" && shipperId?.toString() === userId.toString()) ||
    (role === "driver" && Boolean(driverRoom));

  if (!allowed) {
    const error = new Error("You are not authorized to open this shipment chat.");
    error.statusCode = 403;
    throw error;
  }

  return { shipment, customerId, shipperId, isChatLocked };
};

const uploadChatMedia = async (file) => {
  if (!file) return null;

  if (file.mimetype === "application/pdf") {
    const uploaded = await new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: "chat_media",
          resource_type: "raw",
          public_id: `${Date.now()}-${String(file.originalname || "chat-document")
            .replace(/\.pdf$/i, "")
            .replace(/[^a-zA-Z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "")}.pdf`,
        },
        (err, result) => (err ? reject(err) : resolve(result))
      );

      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });

    return {
      type: "pdf",
      url: uploaded.secure_url,
      public_id: uploaded.public_id,
      mimeType: "application/pdf",
      originalName: file.originalname || "Document.pdf",
      size: file.size || file.buffer.length,
    };
  }

  const compressedBuffer = await sharp(file.buffer)
    .rotate()
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 78, mozjpeg: true })
    .toBuffer();

  const uploaded = await new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      { folder: "chat_media", resource_type: "image" },
      (err, result) => (err ? reject(err) : resolve(result))
    );

    streamifier.createReadStream(compressedBuffer).pipe(uploadStream);
  });

  return {
    type: "image",
    url: uploaded.secure_url,
    public_id: uploaded.public_id,
    mimeType: "image/jpeg",
    originalName: file.originalname || "",
    size: compressedBuffer.length,
  };
};
exports.uploadChatMedia = uploadChatMedia;

exports.getOrCreateRoom = async (req, res) => {
  const trace = traceChatRequest(req, res, "getOrCreateRoom");
  try {
    const { role, userId, shipmentId, shipperId: requestedShipperId } =
      getParticipantIds(req);
    const { shipment, customerId, shipperId, isChatLocked } = await getChatShipment({
      shipmentId,
      userId,
      role,
      requestedShipperId,
    });

    if (!customerId || !shipperId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPMENT_CUSTOMER_AND_SHIPPER_ARE_REQUIRED,
      });
    }

    const room = await getOrCreateChatRoom({
      customerId,
      shipperId,
      shipmentId,
    });
    const acceptedQuote = await ShipmentQuote.findOne({
      shipment: shipmentId,
      shipper: shipperId,
      status: "accepted",
      isCancelled: { $ne: true },
      assignedDriver: { $ne: null },
    }).populate("vehicle", "driver").sort({ updatedAt: -1 }).lean();
    const driverId = acceptedQuote?.vehicle?.driver || acceptedQuote?.assignedDriver || room.participants.find((participant) => participant.role === "driver")?.userId;
    const driverRecord = driverId ? await Driver.findById(driverId).select("_id name").lean() : null;
    const selfDriver = !driverRecord && driverId
      ? await Shipper.findOne({ _id: driverId, selfDriverEnabled: true }).select("_id name").lean()
      : null;

    return res.status(200).json({
      success: true,
      room,
      roomId: room._id,
      shipment: {
        _id: shipment._id,
        shipmentCode: shipment.shipmentCode,
        status: shipment.status,
        isChatLocked,
        pickupLocation: shipment.pickupLocation,
        deliveryLocation: shipment.deliveryLocation,
      },
      driver: driverRecord || selfDriver
        ? {
            _id: String((driverRecord || selfDriver)._id),
            name: (driverRecord || selfDriver).name,
            isSelfDriver: String((driverRecord || selfDriver)._id) === String(shipperId),
          }
        : null,
      driverInChat: Boolean(room.participants.some(
        (participant) => participant.role === "driver" && String(participant.userId) === String(driverId)
      )),
    });
  } catch (error) {
    
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to open chat room.",
    });
  }
};

exports.getRoomMessages = async (req, res) => {
  const trace = traceChatRequest(req, res, "getRoomMessages");
  try {
    const { roomId } = req.params;
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 200);
    const room = await ensureRoomParticipant({
      roomId,
      userId: req.user._id,
      role: inferRole(req),
    });

    if (!room) {
      return res.status(403).json({
        success: false,
        message: apiResponse.YOU_ARE_NOT_AUTHORIZED_TO_VIEW_THIS_CHAT,
      });
    }

    if (room.shipment) {
      await getChatShipment({
        shipmentId: room.shipment,
        userId: req.user._id,
        role: inferRole(req),
        requestedShipperId: getRoomParticipantId(room, "shipper"),
      });
    }

    const relatedRoomIds = await getRelatedRoomIds(room);
    const messageQuery = { chatRoom: { $in: relatedRoomIds } };
    const driverJoinedAt = getDriverJoinTime(room, req.user._id, inferRole(req));
    if (driverJoinedAt) messageQuery.createdAt = { $gte: driverJoinedAt };
    const messages = await Message.find(messageQuery)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    messages.reverse();

    trace("history.loaded", { count: messages.length });
    const enrichedMessages = await Promise.all(messages.map(async (message) => {
      const Model = message.senderRole === "shipper" ? Shipper : message.senderRole === "driver" ? Driver : require("../../models/customer/customerModel");
      const sender = await Model.findById(message.senderId).select("name firstName lastName profileImage profilePicture photo").lean();
      return { ...message, chatRoom: roomId, senderName: sender?.name || [sender?.firstName, sender?.lastName].filter(Boolean).join(" ") || message.senderRole, senderImage: sender?.profileImage || sender?.profilePicture || sender?.photo || null };
    }));
    return res.status(200).json({ success: true, messages: enrichedMessages });
  } catch (error) {
    
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || apiResponse.FAILED_TO_LOAD_MESSAGES,
    });
  }
};

exports.addAssignedDriverToRoom = async (req, res) => {
  const trace = traceChatRequest(req, res, "addAssignedDriverToRoom");
  try {
    const shipperId = req.user?._id;
    const room = await ChatRoom.findById(req.params.roomId);
    if (!room) return res.status(404).json({ success: false, message: "Chat room not found." });

    const isShipperInRoom = room.participants.some(
      (participant) => participant.role === "shipper" && String(participant.userId) === String(shipperId)
    );
    if (!isShipperInRoom || !room.shipment) {
      return res.status(403).json({ success: false, message: "You cannot add a driver to this chat." });
    }

    const acceptedQuote = await ShipmentQuote.findOne({
      shipment: room.shipment,
      shipper: shipperId,
      status: "accepted",
      isCancelled: { $ne: true },
      assignedDriver: { $ne: null },
    }).populate("vehicle", "driver").sort({ updatedAt: -1 });

    const assignedDriverId = acceptedQuote?.vehicle?.driver || acceptedQuote?.assignedDriver;
    if (!assignedDriverId) {
      return res.status(400).json({ success: false, message: "Assign a driver to this shipment first." });
    }

    const currentDriver = room.participants.find((participant) => participant.role === "driver");
    const assignedDriverRecord = await Driver.findById(assignedDriverId).select("_id name").lean();
    const assignedSelfDriver = !assignedDriverRecord
      ? await Shipper.findOne({ _id: assignedDriverId, selfDriverEnabled: true }).select("_id name").lean()
      : null;
    const assignedDriver = assignedDriverRecord || assignedSelfDriver;
    if (currentDriver && String(currentDriver.userId) === String(assignedDriverId)) {
      return res.status(200).json({
        success: true,
        message: "The assigned driver is already in this chat.",
        driverId: String(assignedDriverId),
        driver: assignedDriver
          ? { _id: String(assignedDriver._id), name: assignedDriver.name, isSelfDriver: String(assignedDriver._id) === String(shipperId) }
          : null,
        driverInChat: true,
      });
    }

    room.participants = room.participants.filter((participant) => participant.role !== "driver");
    room.participants.push({ userId: assignedDriverId, role: "driver", joinedAt: new Date() });
    await room.save();


    const message = await Message.create({
      chatRoom: room._id,
      senderId: shipperId,
      senderRole: "shipper",
      message: currentDriver
        ? `Driver changed to ${assignedDriver?.name || "the assigned driver"}`
        : `Driver added: ${assignedDriver?.name || "the assigned driver"}`,
    });
    room.lastMessage = message.message;
    room.lastMessageAt = message.createdAt;
    await room.save();

    const io = req.app.get("io");
    if (io) {
      const relatedRoomIds = await getRelatedRoomIds(room);
      relatedRoomIds.forEach((relatedRoomId) => {
        io.to(relatedRoomId).emit("receiveMessage", {
          ...message.toObject(),
          chatRoom: relatedRoomId,
        });
      });
      emitToUser(io, {
        role: "driver",
        userId: String(assignedDriverId),
        event: "horse_shipt:chat_message_created",
        payload: {
          shipmentId: String(room.shipment),
          roomId: String(room._id),
          message,
        },
      });
    }

    return res.status(200).json({
      success: true,
      message: "Assigned driver added to this chat.",
      driverId: String(assignedDriverId),
      driver: assignedDriver
        ? { _id: String(assignedDriver._id), name: assignedDriver.name, isSelfDriver: String(assignedDriver._id) === String(shipperId) }
        : null,
      driverInChat: true,
      chatMessage: message,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to add the assigned driver to this chat.",
    });
  }
};

exports.removeAssignedDriverFromRoom = async (req, res) => {
  try {
    const shipperId = req.user?._id;
    const room = await ChatRoom.findById(req.params.roomId);
    if (!room) return res.status(404).json({ success: false, message: "Chat room not found." });
    const isShipperInRoom = room.participants.some(
      (participant) => participant.role === "shipper" && String(participant.userId) === String(shipperId)
    );
    if (!isShipperInRoom || !room.shipment) {
      return res.status(403).json({ success: false, message: "You cannot remove a driver from this chat." });
    }

    const quote = await ShipmentQuote.findOne({
      shipment: room.shipment,
      shipper: shipperId,
      status: "accepted",
      isCancelled: { $ne: true },
      assignedDriver: { $ne: null },
    }).sort({ updatedAt: -1 }).select("assignedDriver").lean();
    if (!quote?.assignedDriver) {
      return res.status(400).json({ success: false, message: "No assigned driver was found for this shipment." });
    }

    const driverId = String(quote.assignedDriver);
    const wasInChat = room.participants.some(
      (participant) => participant.role === "driver" && String(participant.userId) === driverId
    );
    room.participants = room.participants.filter(
      (participant) => !(participant.role === "driver" && String(participant.userId) === driverId)
    );
    let chatMessage = null;
    if (wasInChat) {
      await room.save();
      chatMessage = await Message.create({
        chatRoom: room._id,
        senderId: shipperId,
        senderRole: "shipper",
        message: "Driver removed",
      });
      room.lastMessage = chatMessage.message;
      room.lastMessageAt = chatMessage.createdAt;
      await room.save();

      const io = req.app.get("io");
      if (io) {
        const relatedRoomIds = await getRelatedRoomIds(room);
        relatedRoomIds.forEach((relatedRoomId) => {
          io.to(relatedRoomId).emit("receiveMessage", {
            ...chatMessage.toObject(),
            chatRoom: relatedRoomId,
          });
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: wasInChat ? "Assigned driver removed from this chat." : "The assigned driver is already removed from this chat.",
      driverInChat: false,
      chatMessage,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to remove the assigned driver from this chat.",
    });
  }
};

exports.sendRoomMessage = async (req, res) => {
  const trace = traceChatRequest(req, res, "sendRoomMessage");
  try {
    const { roomId } = req.params;
    const requestRole = inferRole(req);
    const messageText = (req.body.message || "").trim();
    const room = await ensureRoomParticipant({
      roomId,
      userId: req.user._id,
      role: requestRole,
    });

    if (!room) {
      return res.status(403).json({
        success: false,
        message: apiResponse.YOU_ARE_NOT_AUTHORIZED_TO_SEND_MESSAGES_IN_THIS_CHAT,
      });
    }

    const driverJoinedAt = getDriverJoinTime(room, req.user._id, requestRole);
    if (driverJoinedAt && new Date() < driverJoinedAt) {
      return res.status(403).json({ success: false, message: "Chat access has not started yet." });
    }

    if (room.shipment) {
      const shipment = await getChatShipment({
        shipmentId: room.shipment,
        userId: req.user._id,
        role: requestRole,
        requestedShipperId: getRoomParticipantId(room, "shipper"),
      });

      if (shipment.isChatLocked) {
        return res.status(403).json({
          success: false,
          message: apiResponse.CHAT_IS_LOCKED_AFTER_SHIPMENT_COMPLETION,
        });
      }
    }

    if (!messageText && !req.file) {
      return res.status(400).json({
        success: false,
        message: apiResponse.MESSAGE_OR_IMAGE_IS_REQUIRED,
      });
    }

    trace("media.upload.start", { hasFile: Boolean(req.file) });
    const mediaItem = req.file ? await uploadChatMedia(req.file) : null;
    trace("media.upload.finish", { hasMedia: Boolean(mediaItem) });

    const chatMessage = await Message.create({
      chatRoom: roomId,
      senderId: req.user._id,
      senderRole: requestRole,
      message: messageText,
      media: mediaItem ? [mediaItem] : [],
    });

    trace("message.saved", { messageId: chatMessage._id, roomId });
    await ChatRoom.findByIdAndUpdate(roomId, {
      lastMessage: messageText || (mediaItem?.type === "pdf" ? "PDF" : "Image"),
      lastMessageAt: new Date(),
    });

    const receiver = room.participants.find(
      (participant) =>
        participant.userId.toString() !== req.user._id.toString() ||
        participant.role !== requestRole
    );

    const io = req.app.get("io");
    if (io) {
      const sharedAdapterReady = await req.app.get("ioAdapterReady");
      if (process.env.REDIS_URL && !sharedAdapterReady) {
        // Persisted messages still succeed; socket connections are rejected
        // until the shared adapter returns.
        
      }

      const relatedRoomIds = await getRelatedRoomIds(room);
      relatedRoomIds.forEach((relatedRoomId) => {
        trace("message.broadcast", { messageId: chatMessage._id, targetRoomId: relatedRoomId });
        io.to(relatedRoomId).emit("receiveMessage", {
          ...chatMessage.toObject(),
          chatRoom: relatedRoomId,
        });
      });

      if (receiver) {
        emitToUser(io, {
          role: receiver.role,
          userId: receiver.userId,
          event: "horse_shipt:chat_message_created",
          payload: {
            message: chatMessage,
            shipmentId: room.shipment,
            customerId: getRoomParticipantId(room, "customer"),
            shipperId: getRoomParticipantId(room, "shipper"),
          },
          notification: {
            type: "chat_message",
            title: "New chat message",
            message:
              requestRole === "customer"
                ? "A customer sent you a message"
                : "A shipper sent you a message",
          },
        });
      }
    }

    if (receiver) {
      notifyChatReceiver({
        receiverRole: receiver.role,
        receiverId: receiver.userId,
        senderRole: requestRole,
        messageText: messageText || (mediaItem?.type === "pdf" ? "PDF" : "Image"),
        shipmentId: room.shipment,
      });
    }

    return res.status(201).json({
      success: true,
      message: apiResponse.MESSAGE_SENT_SUCCESSFULLY,
      data: chatMessage,
    });
  } catch (error) {
    
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to send message.",
    });
  }
};

exports.editRoomMessage = async (req, res) => {
  const trace = traceChatRequest(req, res, "editRoomMessage");
  try {
    const { roomId, messageId } = req.params;
    const requestRole = inferRole(req);
    const messageText = (req.body.message || "").trim();

    if (!messageText) {
      return res.status(400).json({
        success: false,
        message: apiResponse.MESSAGE_OR_IMAGE_IS_REQUIRED,
      });
    }

    const room = await ensureRoomParticipant({
      roomId,
      userId: req.user._id,
      role: requestRole,
    });

    if (!room) {
      return res.status(403).json({
        success: false,
        message: apiResponse.YOU_ARE_NOT_AUTHORIZED_TO_SEND_MESSAGES_IN_THIS_CHAT,
      });
    }

    if (room.shipment) {
      const shipment = await getChatShipment({
        shipmentId: room.shipment,
        userId: req.user._id,
        role: requestRole,
        requestedShipperId: getRoomParticipantId(room, "shipper"),
      });

      if (shipment.isChatLocked) {
        return res.status(403).json({
          success: false,
          message: apiResponse.CHAT_IS_LOCKED_AFTER_SHIPMENT_COMPLETION,
        });
      }
    }

    const relatedRoomIds = await getRelatedRoomIds(room);
    const messageQuery = {
      _id: messageId,
      chatRoom: { $in: relatedRoomIds },
    };
    const driverJoinedAt = getDriverJoinTime(room, req.user._id, requestRole);
    if (driverJoinedAt) messageQuery.createdAt = { $gte: driverJoinedAt };
    const message = await Message.findOne(messageQuery);

    if (!message) {
      return res.status(404).json({
        success: false,
        message: "Message not found.",
      });
    }

    if (message.isDeleted) {
      return res.status(400).json({
        success: false,
        message: "Deleted messages cannot be edited.",
      });
    }

    if (
      message.senderId.toString() !== req.user._id.toString() ||
      message.senderRole !== requestRole
    ) {
      return res.status(403).json({
        success: false,
        message: "You can edit only your own message.",
      });
    }

    const createdAt = new Date(message.createdAt).getTime();
    if (Date.now() - createdAt > MESSAGE_MUTATION_WINDOW_MS) {
      return res.status(400).json({
        success: false,
        message: "Message can be edited only within 1 minute.",
      });
    }

    message.message = messageText;
    message.isEdited = true;
    message.editedAt = new Date();
    await message.save();

    const io = req.app.get("io");
    if (io) {
      relatedRoomIds.forEach((relatedRoomId) => {
        io.to(relatedRoomId).emit("messageEdited", {
          ...message.toObject(),
          chatRoom: relatedRoomId,
        });
      });
    }

    return res.status(200).json({
      success: true,
      message: "Message updated successfully.",
      data: message,
    });
  } catch (error) {
    
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to edit message.",
    });
  }
};

exports.deleteRoomMessage = async (req, res) => {
  const trace = traceChatRequest(req, res, "deleteRoomMessage");
  try {
    const { roomId, messageId } = req.params;
    const requestRole = inferRole(req);

    const room = await ensureRoomParticipant({
      roomId,
      userId: req.user._id,
      role: requestRole,
    });

    if (!room) {
      return res.status(403).json({
        success: false,
        message: apiResponse.YOU_ARE_NOT_AUTHORIZED_TO_SEND_MESSAGES_IN_THIS_CHAT,
      });
    }

    if (room.shipment) {
      const shipment = await getChatShipment({
        shipmentId: room.shipment,
        userId: req.user._id,
        role: requestRole,
        requestedShipperId: getRoomParticipantId(room, "shipper"),
      });

      if (shipment.isChatLocked) {
        return res.status(403).json({
          success: false,
          message: apiResponse.CHAT_IS_LOCKED_AFTER_SHIPMENT_COMPLETION,
        });
      }
    }

    const relatedRoomIds = await getRelatedRoomIds(room);
    const messageQuery = {
      _id: messageId,
      chatRoom: { $in: relatedRoomIds },
    };
    const driverJoinedAt = getDriverJoinTime(room, req.user._id, requestRole);
    if (driverJoinedAt) messageQuery.createdAt = { $gte: driverJoinedAt };
    const message = await Message.findOne(messageQuery);

    if (!message) {
      return res.status(404).json({
        success: false,
        message: "Message not found.",
      });
    }

    if (
      message.senderId.toString() !== req.user._id.toString() ||
      message.senderRole !== requestRole
    ) {
      return res.status(403).json({
        success: false,
        message: "You can delete only your own message.",
      });
    }

    if (message.isDeleted) {
      return res.status(400).json({
        success: false,
        message: "Message is already deleted.",
      });
    }

    const createdAt = new Date(message.createdAt).getTime();
    if (Date.now() - createdAt > MESSAGE_MUTATION_WINDOW_MS) {
      return res.status(400).json({
        success: false,
        message: "Message can be deleted only within 1 minute.",
      });
    }

    message.message = "";
    message.media = [];
    message.isDeleted = true;
    message.deletedAt = new Date();
    message.deletedBy = req.user._id;
    await message.save();

    const io = req.app.get("io");
    if (io) {
      relatedRoomIds.forEach((relatedRoomId) => {
        io.to(relatedRoomId).emit("messageDeleted", {
          ...message.toObject(),
          chatRoom: relatedRoomId,
        });
      });
    }

    return res.status(200).json({
      success: true,
      message: "Message deleted successfully.",
      data: message,
    });
  } catch (error) {
    
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to delete message.",
    });
  }
};
