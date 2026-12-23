const { dashboardStatus, paginateDashboard } = require("../../utils/customerDashboardShipments");
const { apiResponse } = require("../../responses/api.response");
const Customer = require("../../models/customer/customerModel");
const CustomerShipment = require("../../models/customer/CustomerShipment");
const CustomerWishlist = require("../../models/customer/CustomerWishlist");
const CustomerNotification = require("../../models/customer/CustomerNotificationModel");
const ShipmentQuote = require("../../models/shipper/ShipmentQuote");
const ShipmentQuestion = require("../../models/common/ShipmentQuestion");
const ShipmentInvitation = require("../../models/common/ShipmentInvitation");
const cloudinary = require("../../utils/cloudinary");
const sendEmail = require("../../utils/sendShipmentInviteEmail");
const webpush = require("web-push");
const mongoose = require("mongoose");
const fs = require("fs");
const crypto = require("crypto");
const sharp = require("sharp");
const normalizeHorseImage = require("../../utils/normalizeHorseImage");
const { sendAdminNotification } = require("../../utils/adminNotifications");
const { buildFrontendUrl, getFrontendUrl } = require("../../utils/frontendUrl");
const {
  baseTemplate,
  detailTable,
  escapeHtml,
} = require("../../utils/mailTemplates/baseTemplate");

// ---------------- Helper: Upload to Cloudinary ----------------
const uploadToCloudinary = async (file, type = "photo") => {
  if (!file) return null;
  try {
    const resourceType =
      file.mimetype === "application/pdf" || type === "document"
        ? "raw"
        : "image";
    const folder = type === "photo" ? "horses/photos" : "horses/documents";

    let result;
    if (file.buffer) {
      const dataUri = `data:${file.mimetype};base64,${file.buffer.toString(
        "base64"
      )}`;
      result = await cloudinary.uploader.upload(dataUri, {
        folder,
        resource_type: resourceType,
        ...(resourceType === "image" ? { transformation: [{ width: 1024, height: 768, crop: "pad", background: "rgb:e9e3d7", gravity: "center", quality: "auto", fetch_format: "auto" }] } : {}),
      });
    } else if (file.path) {
      result = await cloudinary.uploader.upload(file.path, {
        folder,
        resource_type: resourceType,
        ...(resourceType === "image" ? { transformation: [{ width: 1024, height: 768, crop: "pad", background: "rgb:e9e3d7", gravity: "center", quality: "auto", fetch_format: "auto" }] } : {}),
      });
    }

    return { url: result.secure_url, public_id: result.public_id };
  } catch (err) {
    // Never silently turn an upload failure into a successful metadata update.
    // Returning a null media object made the UI appear to save while deleting
    // the only existing photo. Surface the upload error so the client can retry.
    const uploadError = new Error(`Horse photo upload failed: ${err.message || "unknown error"}`);
    uploadError.status = 502;
    throw uploadError;
  }
};

// ---------------- Helper: Delete from Cloudinary ----------------
const deleteFromCloudinary = async (public_id) => {
  if (!public_id) return;
  try {
    await cloudinary.uploader.destroy(public_id, { resource_type: "auto" });
  } catch (err) {
    
  }
};

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

const isImage = (file) => {
  return file.mimetype && file.mimetype.startsWith("image/");
};

const getFileSizeBytes = (file) => {
  if (file.buffer) return file.buffer.length;
  if (file.size) return file.size;
  return 0;
};

const cleanupUploadedFiles = async (files = []) => {
  await Promise.all(
    files.map((file) =>
      file.path ? fs.promises.unlink(file.path).catch(() => {}) : Promise.resolve()
    )
  );
};

const normalizeMediaRef = (value) => {
  if (!value) return null;

  if (typeof value === "string") {
    const url = value.trim();
    return url ? { url, public_id: null } : null;
  }

  if (typeof value === "object") {
    const url = value.url || value.secure_url || value.path;
    if (!url) return null;
    return {
      url,
      public_id: value.public_id || value.publicId || null,
    };
  }

  return null;
};

// Image processing (client requirement applied)
const processImage = async (file) => {
  try {
    if (!file.buffer) return file.buffer;

    return await sharp(file.buffer)
      .resize({
        width: 1024,
        height: 768,
        fit: "inside", // maintain aspect ratio
        withoutEnlargement: true, // don't upscale small images
      })
      .jpeg({ quality: 70 })
      .toBuffer();
  } catch (err) {
    
    return file.buffer;
  }
};

const getUserName = (user) =>
  user?.name || user?.fullName || user?.email || "Customer";

const buildNoteEntry = (note, user) => ({
  note: note.trim(),
  user: user?._id,
  userRole: user?.role || "customer",
  userName: getUserName(user),
  createdAt: new Date(),
});

const appendNoteIfNew = (existingLog = [], nextNote, user) => {
  const note = typeof nextNote === "string" ? nextNote.trim() : "";
  if (!note) return existingLog || [];

  const log = Array.isArray(existingLog) ? existingLog : [];
  const lastNote = log.length ? String(log[log.length - 1]?.note || "").trim() : "";
  if (lastNote === note) return log;

  return [...log, buildNoteEntry(note, user)];
};

const attachQuestionSummary = async (shipments) => {
  const plainShipments = shipments.map((shipment) =>
    typeof shipment.toObject === "function" ? shipment.toObject() : shipment
  );
  const shipmentIds = plainShipments.map((shipment) => shipment._id);

  if (!shipmentIds.length) return plainShipments;

  const [questionCounts, quoteCounts] = await Promise.all([ShipmentQuestion.aggregate([
    { $match: { shipmentId: { $in: shipmentIds } } },
    {
      $group: {
        _id: "$shipmentId",
        total: { $sum: 1 },
        pending: {
          $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
        },
        answered: {
          $sum: { $cond: [{ $eq: ["$status", "answered"] }, 1, 0] },
        },
        unreadForCustomer: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ["$status", "pending"] },
                  { $eq: ["$readByCustomerAt", null] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]), ShipmentQuote.aggregate([
    { $match: { shipment: { $in: shipmentIds } } },
    { $group: { _id: "$shipment", total: { $sum: 1 }, pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } } } },
  ])]);

  const summaryByShipment = questionCounts.reduce((acc, item) => {
    acc[item._id.toString()] = {
      total: item.total || 0,
      pending: item.pending || 0,
      answered: item.answered || 0,
      unreadForCustomer: item.unreadForCustomer || 0,
    };
    return acc;
  }, {});
  const quoteSummaryByShipment = quoteCounts.reduce((acc, item) => {
    acc[item._id.toString()] = { total: item.total || 0, pending: item.pending || 0 };
    return acc;
  }, {});

  return plainShipments.map((shipment) => ({
    ...shipment,
    questionSummary: summaryByShipment[shipment._id.toString()] || {
      total: 0,
      pending: 0,
      answered: 0,
      unreadForCustomer: 0,
    },
    quoteSummary: quoteSummaryByShipment[shipment._id.toString()] || { total: 0, pending: 0 },
  }));
};

const normalizeCustomerShipmentStatus = ({ shipment, acceptedQuote = null }) => {
  if (!shipment) return shipment;

  const plainShipment =
    typeof shipment.toObject === "function" ? shipment.toObject() : shipment;
  const isCompletedByShipment =
    plainShipment.status === "delivered" ||
    Boolean(plainShipment.deliveredAt) ||
    plainShipment.deliveryOtpVerified === true;
  const isCompletedByQuote =
    acceptedQuote?.tripStatus === "completed" ||
    Boolean(acceptedQuote?.deliveredAt) ||
    Boolean(acceptedQuote?.taxInvoices?.customer?.url) ||
    acceptedQuote?.payoutStatus === "transferred";
  const normalizedStatus =
    isCompletedByShipment || isCompletedByQuote
      ? "delivered"
      : plainShipment.status;

  return {
    ...plainShipment,
    status: normalizedStatus,
    quoteId: acceptedQuote?._id || plainShipment.quoteId || null,
    taxInvoices: acceptedQuote?.taxInvoices || plainShipment.taxInvoices || null,
    quoteTripStatus:
      acceptedQuote?.tripStatus || plainShipment.quoteTripStatus || null,
    isCompleted: normalizedStatus === "delivered",
  };
};

// ---------------- Helper: Fetch Shipment By ID ----------------
exports.fetchShipmentById = async (shipmentId, userId) => {
  if (!mongoose.Types.ObjectId.isValid(shipmentId)) return null;

  const shipment = await CustomerShipment.findById(shipmentId);
  if (!shipment) {
    return null;
  }

  if (shipment.customer.toString() !== userId.toString()) {
    return null;
  }
  return shipment;
};

// ============================================================
// ===================== CREATE SHIPMENT ======================
// ============================================================
exports.createShipment = async (req, res) => {
  try {
    const customerId = req.user._id;
    const rawNumberOfHorses = String(req.body.numberOfHorses || "").trim();
    const numberOfHorses = /^\d+$/.test(rawNumberOfHorses)
      ? Number(rawNumberOfHorses)
      : NaN;

    if (isNaN(numberOfHorses) || numberOfHorses < 1) {
      return res
        .status(400)
        .json({ success: false, message: apiResponse.INVALID_NUMBEROFHORSES });
    }

    // ===== FILE MAP =====
    const fileMap = {};
    (req.files || []).forEach((file) => {
      fileMap[file.fieldname] = file;
    });

    // ===== HORSE DATA =====
    let horseData = [];
    try {
      horseData = req.body.horses
        ? Array.isArray(req.body.horses)
          ? req.body.horses
          : JSON.parse(req.body.horses)
        : [];
    } catch (_error) {
      return res.status(400).json({
        success: false,
        message: "Horse details must contain valid JSON",
      });
    }
    if (!Array.isArray(horseData)) {
      return res.status(400).json({
        success: false,
        message: "Horse details must be an array",
      });
    }

    const horses = [];

    for (let i = 0; i < horseData.length; i++) {
      const h = horseData[i];
      const horseNote = typeof h.notes === "string" ? h.notes.trim() : "";

      const horseObj = {
        registeredName: h.registeredName || "",
        barnName: h.barnName || "",
        breed: h.breed || "",
        colour: h.colour || "",
        age: h.age || null,
        sex: h.sex || "",
        generalInfo: h.generalInfo || "",
        notes: horseNote,
        notesLog: horseNote ? [buildNoteEntry(horseNote, req.user)] : [],
        requestedStallSize: h.stallType || "Box",
        documents: {},
      };

      // ===== FILE HANDLER =====
      const handleFile = async (field, type) => {
        const key = `horses[${i}][${field}]`;
        // Accept both indexed multipart names and the single-horse fallback
        // used by some browsers/forms.
        const uploadedFile =
          fileMap[key] ||
          (i === 0 ? fileMap[field] : null) ||
          (field === "photo" && i === 0
            ? (req.files || []).find((candidate) =>
                String(candidate.mimetype || "").startsWith("image/")
              )
            : null);
        if (!uploadedFile) return null;

        const file = uploadedFile;

        if (getFileSizeBytes(file) > MAX_FILE_SIZE) {
          const error = new Error(`${field} too large (Max 5MB)`);
          error.status = 400;
          throw error;
        }

        if (!file.buffer && file.path) {
          const fs = require("fs");
          file.buffer = fs.readFileSync(file.path);
        }

        if (file.buffer && isImage(file)) {
          file.buffer =
            field === "photo"
              ? await normalizeHorseImage(file.buffer)
              : await processImage(file);
          if (field === "photo") file.mimetype = "image/jpeg";
        }

        return await uploadToCloudinary(file, type);
      };

      // ===== FILES =====
      horseObj.photo =
        (await handleFile("photo", "photo")) ||
        normalizeMediaRef(h.photoUrl || h.photo);
      horseObj.documents.coggins = await handleFile("cogins", "document");
      horseObj.documents.healthCertificate = await handleFile(
        "healthCertificate",
        "document"
      );
      horseObj.documents.other = await handleFile("otherDocuments", "document");

      horses.push(horseObj);
    }

    // ===== EMAIL =====
    const normalizedEmail = req.body.recipientEmail
      ? req.body.recipientEmail.toLowerCase().trim()
      : null;

    let recipientUser = null;
    if (normalizedEmail) {
      recipientUser = await Customer.findOne({
        email: normalizedEmail,
      });
    }

    // ===== DATE RANGE VALIDATION =====
    if (!req.body.pickupStartDate || !req.body.pickupEndDate) {
      return res.status(400).json({
        success: false,
        message: apiResponse.PICKUP_DATE_RANGE_REQUIRED,
      });
    }

    if (!req.body.deliveryStartDate || !req.body.deliveryEndDate) {
      return res.status(400).json({
        success: false,
        message: apiResponse.DELIVERY_DATE_RANGE_REQUIRED,
      });
    }

    // Same-day delivery is allowed, but delivery cannot begin before the
    // first day of the pickup window.
    if (req.body.pickupStartDate > req.body.pickupEndDate) {
      return res.status(400).json({ success: false, message: "Pickup end date cannot be before pickup start date" });
    }
    if (req.body.deliveryStartDate > req.body.deliveryEndDate) {
      return res.status(400).json({ success: false, message: "Delivery end date cannot be before delivery start date" });
    }
    if (req.body.deliveryStartDate < req.body.pickupStartDate || req.body.deliveryEndDate < req.body.pickupStartDate) {
      return res.status(400).json({ success: false, message: "Delivery dates cannot be before the pickup start date" });
    }

    // ===== CREATE SHIPMENT =====
    const shipmentNote =
      typeof req.body.additionalInfo === "string"
        ? req.body.additionalInfo.trim()
        : "";

    let invitedShippers = [];
    if (req.body.invitedShippers) {
      let ids;
      try { ids = Array.isArray(req.body.invitedShippers) ? req.body.invitedShippers : JSON.parse(req.body.invitedShippers); } catch { ids = []; }
      ids = [...new Set((ids || []).map(String).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
      const allowed = await CustomerWishlist.find({ customer: customerId, shipper: { $in: ids } }).select("shipper").lean();
      invitedShippers = allowed.map(({ shipper }) => ({ shipper, status: "pending" }));
    }

    const shipment = new CustomerShipment({
      customer: customerId,

      pickupLocation: req.body.pickupLocation,
      pickupCoords: {
        latitude: parseFloat(req.body.pickupLat),
        longitude: parseFloat(req.body.pickupLng),
      },
      pickupTimeOption: req.body.pickupTimeOption,

      // DATE RANGE
      pickupDateRange: {
        start: new Date(req.body.pickupStartDate),
        end: new Date(req.body.pickupEndDate),
      },

      deliveryLocation: req.body.deliveryLocation,
      deliveryCoords: {
        latitude: parseFloat(req.body.deliveryLat),
        longitude: parseFloat(req.body.deliveryLng),
      },
      deliveryTimeOption: req.body.deliveryTimeOption,

      // DATE RANGE
      deliveryDateRange: {
        start: new Date(req.body.deliveryStartDate),
        end: new Date(req.body.deliveryEndDate),
      },

      numberOfHorses,
      additionalInfo: shipmentNote,
      additionalInfoLog: shipmentNote
        ? [buildNoteEntry(shipmentNote, req.user)]
        : [],
      horses,

      publish: req.body.publish === "true" || req.body.publish === true,
      status: "pending",

      recipientEmail: normalizedEmail,
      recipientUser: recipientUser ? recipientUser._id : null,
      invitedShippers,

      currentLocation: {
        latitude: parseFloat(req.body.pickupLat),
        longitude: parseFloat(req.body.pickupLng),
      },
    });

    if (!shipment.shipmentCode) {
      const year = new Date().getFullYear();
      const shortId = shipment._id.toString().slice(-6).toUpperCase();
      shipment.shipmentCode = `HS-SHIP-${year}-${shortId}`;
    }

    await shipment.save();

    // Create targeted quote invitations for selected favorite shippers.
    if (invitedShippers.length && shipment.publish) {
      await ShipmentInvitation.insertMany(invitedShippers.map((invite) => ({
        shipment: shipment._id,
        customer: customerId,
        shipper: invite.shipper,
        shipmentCode: shipment.shipmentCode || shipment._id.toString(),
        pickupLocation: shipment.pickupLocation,
        pickupCoords: shipment.pickupCoords,
        deliveryLocation: shipment.deliveryLocation,
        deliveryCoords: shipment.deliveryCoords,
      })), { ordered: false });
    }

    sendAdminNotification({
      title: "New shipment added",
      message: `${req.user?.name || req.user?.email || "A customer"} added shipment ${
        shipment.shipmentCode || shipment._id
      }.`,
      event: "horse_shipt:shipment_created",
      type: "shipment_created",
      data: {
        shipmentId: shipment._id,
        shipmentCode: shipment.shipmentCode,
        customerId,
        pickupLocation: shipment.pickupLocation,
        deliveryLocation: shipment.deliveryLocation,
      },
    }).catch((error) =>
      undefined
    );

    return res.status(201).json({
      success: true,
      shipment,
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }

    return res.status(500).json({
      success: false,
      message: err.message || "Server Error",
    });
  } finally {
    await cleanupUploadedFiles(req.files);
  }
};

// ============================================================
// ================= GET SHIPMENTS BY CUSTOMER =================
// ============================================================
exports.getUpcomingShipmentsByCustomer = async (req, res) => {
  try {
    // The dashboard's default view only renders one page. Fetch that page
    // directly instead of loading and summarizing every shipment first.
    if (req.query.dashboard === "true" && (!req.query.filter || req.query.filter === "all")) {
      const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 4));
      const requestedPage = Math.max(1, parseInt(req.query.page, 10) || 1);
      const skip = (requestedPage - 1) * limit;
      const customerQuery = { customer: req.user._id };

      const [pageShipments, total] = await Promise.all([
        CustomerShipment.find(customerQuery)
          .select("_id createdAt status publish numberOfHorses horses.registeredName horses.photo pickupLocation deliveryLocation pickupDateRange deliveryDateRange deliveredAt deliveryOtpVerified quoteId taxInvoices quoteTripStatus")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        CustomerShipment.countDocuments(customerQuery),
      ]);

      const shipmentIds = pageShipments.map((shipment) => shipment._id);
      const [acceptedQuotes, shipmentsWithQuestions, pendingCounts] = await Promise.all([
        ShipmentQuote.find({ shipment: { $in: shipmentIds }, status: "accepted" })
          .select("_id shipment taxInvoices totalPrice paymentStatus payoutStatus tripStatus deliveredAt")
          .lean(),
        attachQuestionSummary(pageShipments),
        shipmentIds.length
          ? ShipmentQuote.aggregate([
              {
                $match: {
                  shipment: { $in: shipmentIds },
                  status: "pending",
                  isActive: { $ne: false },
                  isCancelled: { $ne: true },
                  $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
                },
              },
              { $group: { _id: "$shipment", count: { $sum: 1 } } },
            ])
          : Promise.resolve([]),
      ]);

      const acceptedByShipment = new Map(
        acceptedQuotes.map((quote) => [String(quote.shipment), quote])
      );
      const pendingByShipment = new Map(
        pendingCounts.map((item) => [String(item._id), item.count])
      );
      const shipmentsForDashboard = shipmentsWithQuestions.map((shipment) => {
        const id = String(shipment._id);
        const acceptedQuote = acceptedByShipment.get(id) || null;
        const openQuoteCount = pendingByShipment.get(id) || 0;
        const normalized = normalizeCustomerShipmentStatus({ shipment, acceptedQuote });
        return {
          ...normalized,
          openQuoteCount,
          dashboardStatus: dashboardStatus(normalized, acceptedQuote, openQuoteCount),
        };
      });

      const totalPages = Math.max(1, Math.ceil(total / limit));
      return res.status(200).json({
        success: true,
        shipments: shipmentsForDashboard,
        pagination: {
          page: Math.min(requestedPage, totalPages),
          limit,
          total,
          totalPages,
        },
      });
    }

    const shipments = await CustomerShipment.find({
      customer: req.user._id,
    })
      .sort({ createdAt: -1 })
      .lean();

    const shipmentIds = shipments.map((shipment) => shipment._id);
    const acceptedQuotes = await ShipmentQuote.find({
      shipment: { $in: shipmentIds },
      status: "accepted",
    })
      .select("_id shipment taxInvoices totalPrice paymentStatus payoutStatus tripStatus deliveredAt")
      .lean();

    const quoteMap = acceptedQuotes.reduce((acc, quote) => {
      acc[quote.shipment.toString()] = quote;
      return acc;
    }, {});

    const shipmentsWithQuestions = await attachQuestionSummary(shipments);
    const normalizedShipments = shipmentsWithQuestions.map((shipment) => {
      const acceptedQuote = quoteMap[shipment._id.toString()];
      return normalizeCustomerShipmentStatus({ shipment, acceptedQuote });
    });

    if (req.query.dashboard === "true") {
      const pendingCounts = await ShipmentQuote.aggregate([
        { $match: { shipment: { $in: shipmentIds }, status: "pending",
          isActive: { $ne: false }, isCancelled: { $ne: true },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] } },
        { $group: { _id: "$shipment", count: { $sum: 1 } } },
      ]);
      const counts = new Map(pendingCounts.map(item => [String(item._id), item.count]));
      const dashboardShipments = normalizedShipments.map(shipment => ({
        ...shipment,
        openQuoteCount: counts.get(String(shipment._id)) || 0,
        dashboardStatus: dashboardStatus(shipment, quoteMap[String(shipment._id)], counts.get(String(shipment._id)) || 0),
      }));
      return res.status(200).json({ success: true, ...paginateDashboard(dashboardShipments, req.query) });
    }
    res.status(200).json({ success: true, shipments: normalizedShipments });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ============================================================
// ==================== GET SHIPMENT BY ID =====================
// ============================================================
exports.getShipmentById = async (req, res) => {
  try {
    const shipment = await exports.fetchShipmentById(
      req.params.shipmentId,
      req.user._id
    );
    if (!shipment) {
      // console.warn("[GET SHIPMENT BY ID] Shipment not found");
      return res
        .status(404)
        .json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND });
    }

    const acceptedQuote = await ShipmentQuote.findOne({
      shipment: shipment._id,
      status: "accepted",
    })
      .select("_id shipment taxInvoices totalPrice paymentStatus payoutStatus tripStatus deliveredAt")
      .lean();

    res.status(200).json({
      success: true,
      shipment: normalizeCustomerShipmentStatus({ shipment, acceptedQuote }),
    });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

exports.getCompletedShipmentsByCustomer = async (req, res) => {
  try {
    const shipments = await CustomerShipment.find({
      customer: req.user._id,
      status: {
        $in: [
          "pending",
          "assigned",
          "picked",
          "in_transit",
          "delivered",
          "cancelled",
          "open_for_offers",
        ],
      },
    })
      .sort({ createdAt: -1 })
      .populate("shipper", "name email phone")
      .lean();

    // ================= GET QUOTES =================
    const shipmentIds = shipments.map((s) => s._id);

    const quotes = await ShipmentQuote.find({
      shipment: { $in: shipmentIds },
      status: "accepted", // only accepted quote
    }).select(
      "_id shipment taxInvoices totalPrice paymentStatus payoutStatus tripStatus deliveredAt"
    );

    // Map shipmentId -> quoteId
    const quoteMap = {};
    quotes.forEach((q) => {
      quoteMap[q.shipment.toString()] = q.toObject ? q.toObject() : q;
    });

    // ================= FINAL RESPONSE =================
    const shipmentsWithQuestions = await attachQuestionSummary(shipments);

    const finalShipments = shipmentsWithQuestions.map((s) => {
      const acceptedQuote = quoteMap[s._id.toString()];
      const normalizedShipment = normalizeCustomerShipmentStatus({
        shipment: s,
        acceptedQuote,
      });

      return {
        ...normalizedShipment,

        // IMPORTANT (ADD THIS)
        quoteId: acceptedQuote?._id || null,
        taxInvoices: acceptedQuote?.taxInvoices || null,
        quoteTripStatus: acceptedQuote?.tripStatus || null,

        // FLAGS
        isCompleted: normalizedShipment.status === "delivered",
        isPending: normalizedShipment.status === "pending",
        isInProgress: ["assigned", "picked", "in_transit"].includes(
          normalizedShipment.status
        ),

        // OPTIONAL
        totalPrice: acceptedQuote?.totalPrice || s.totalPrice || null,
        paymentStatus:
          acceptedQuote?.paymentStatus || s.paymentStatus || "pending",
        payoutStatus:
          acceptedQuote?.payoutStatus || s.payoutStatus || "pending",
        transportType: s.transportType || null,
        pickupTime: s.pickupTime || null,
        estimatedArrivalTime: s.estimatedArrivalTime || null,

        shipperSignature: s.shipperSignature || null,
        customerSignature: s.customerSignature || null,
      };
    });

    res.status(200).json({
      success: true,
      count: finalShipments.length,
      shipments: finalShipments,
    });
  } catch (err) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.SERVER_ERROR_2,
    });
  }
};

exports.updateShipmentByCustomer = async (req, res) => {
  try {
    const shipmentId = req.params.shipmentId;
    const customerId = req.user?._id;

    if (!mongoose.isValidObjectId(shipmentId) || !customerId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_REQUEST,
      });
    }

    const shipment = await CustomerShipment.findOne({
      _id: shipmentId,
      customer: customerId,
    });

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    // ===== DEFINE STATES =====
    const isLocked = ["assigned", "picked", "in_transit", "delivered"].includes(
      shipment.status
    );

    // ===== FILE MAP =====
    const fileMap = {};
    (req.files || []).forEach((file) => {
      fileMap[file.fieldname] = file;
    });

    // =========================================================
    // CASE 1: LOCKED
    // =========================================================
    if (isLocked) {

      if (req.body?.additionalInfo) {
        const nextAdditionalInfo = req.body.additionalInfo.trim();
        shipment.additionalInfo = nextAdditionalInfo;
        shipment.additionalInfoLog = appendNoteIfNew(
          shipment.additionalInfoLog,
          nextAdditionalInfo,
          req.user
        );
      }

      let lockedHorseData = [];
      try {
        lockedHorseData = req.body.horses
          ? Array.isArray(req.body.horses)
            ? req.body.horses
            : JSON.parse(req.body.horses)
          : [];
      } catch (err) {
        return res.status(400).json({
          success: false,
          message: apiResponse.INVALID_HORSES_DATA,
        });
      }
      if (!Array.isArray(lockedHorseData)) {
        return res.status(400).json({
          success: false,
          message: apiResponse.INVALID_HORSES_DATA,
        });
      }

      const updatedHorses = [];

      for (let i = 0; i < shipment.horses.length; i++) {
        const existingHorse = shipment.horses[i];
        const incomingHorse = lockedHorseData[i] || {};

        const horseObj = {
          ...existingHorse.toObject(),
          documents: { ...existingHorse.documents },
        };

        if (incomingHorse.generalInfo !== undefined) {
          horseObj.generalInfo = incomingHorse.generalInfo || "";
        }

        if (incomingHorse.notes !== undefined) {
          const nextNote = incomingHorse.notes.trim();
          horseObj.notes = nextNote;
          horseObj.notesLog = appendNoteIfNew(
            horseObj.notesLog,
            nextNote,
            req.user
          );
        }

        const handleFile = async (field, type) => {
          const key = `horses[${i}][${field}]`;
          if (!fileMap[key]) return null;

          const file = fileMap[key];

          if (getFileSizeBytes(file) > MAX_FILE_SIZE) {
            const error = new Error(`${field} too large (Max 5MB)`);
            error.status = 400;
            throw error;
          }

          if (!file.buffer && file.path) {
            const fs = require("fs");
            file.buffer = fs.readFileSync(file.path);
          }

          if (file.buffer && isImage(file)) {
            file.buffer =
              field === "photo"
                ? await normalizeHorseImage(file.buffer)
                : await processImage(file);
            if (field === "photo") file.mimetype = "image/jpeg";
          }

          return await uploadToCloudinary(file, type);
        };

        const newCoggins = await handleFile("cogins", "document");
        const newHealth = await handleFile("healthCertificate", "document");
        const newOther = await handleFile("otherDocuments", "document");

        if (newCoggins) horseObj.documents.coggins = newCoggins;
        if (newHealth) horseObj.documents.healthCertificate = newHealth;
        if (newOther) horseObj.documents.other = newOther;

        updatedHorses.push(horseObj);
      }

      shipment.horses = updatedHorses;

      await shipment.save();

      return res.status(200).json({
        success: true,
        message: apiResponse.ONLY_DOCUMENTS_AND_NOTES_UPDATED_SHIPMENT_LOCKED,
        shipment,
      });
    }

    // =========================================================
    // CASE 2: NOT LOCKED
    // =========================================================

    // ===== SAFE BODY =====
    const body = req.body || {};

    // ===== BASIC FIELDS (SAFE FIX) =====
    if (body.pickupLocation !== undefined) {
      shipment.pickupLocation = body.pickupLocation;
    }

    if (body.deliveryLocation !== undefined) {
      shipment.deliveryLocation = body.deliveryLocation;
    }

    if (body.additionalInfo !== undefined) {
      const nextAdditionalInfo = body.additionalInfo.trim();
      shipment.additionalInfo = nextAdditionalInfo;
      shipment.additionalInfoLog = appendNoteIfNew(
        shipment.additionalInfoLog,
        nextAdditionalInfo,
        req.user
      );
    }

    if (body.publish !== undefined) {
      shipment.publish = body.publish === "true" || body.publish === true;
    }

    if (body.recipientEmail !== undefined) {
      const recipients = [...new Set(String(body.recipientEmail)
        .split(",")
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean))];
      if (recipients.some((email) => !/^\S+@\S+\.\S+$/.test(email))) {
        return res.status(400).json({ success: false, message: "Invalid recipient email" });
      }
      shipment.recipientEmail = recipients.join(",");
      shipment.recipientInviteSent = false;
    }

    // ===== DATE RANGE =====
    if (body.pickupStartDate && body.pickupEndDate) {
      shipment.pickupDateRange = {
        start: new Date(body.pickupStartDate),
        end: new Date(body.pickupEndDate),
      };
    }

    if (body.deliveryStartDate && body.deliveryEndDate) {
      const pickupStart = body.pickupStartDate || shipment.pickupDateRange?.start;
      const pickupStartDate = pickupStart ? new Date(pickupStart) : null;
      const deliveryStartDate = new Date(body.deliveryStartDate);
      const deliveryEndDate = new Date(body.deliveryEndDate);
      if (deliveryStartDate > deliveryEndDate || (pickupStartDate && (deliveryStartDate < pickupStartDate || deliveryEndDate < pickupStartDate))) {
        return res.status(400).json({ success: false, message: "Delivery dates cannot be before the pickup start date" });
      }
      shipment.deliveryDateRange = {
        start: deliveryStartDate,
        end: deliveryEndDate,
      };
    }

    // ===== HORSE DATA =====
    let horseData = [];

    try {
      horseData = body.horses
        ? Array.isArray(body.horses)
          ? body.horses
          : JSON.parse(body.horses)
        : [];
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_HORSES_DATA,
      });
    }
    if (!Array.isArray(horseData)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_HORSES_DATA,
      });
    }

    const updatedHorses = [];

    for (let i = 0; i < horseData.length; i++) {
      const h = horseData[i];
      const existingHorse = shipment.horses[i] || {};
      const hasIncomingNote = h.notes !== undefined;
      const horseNote = hasIncomingNote
        ? String(h.notes || "").trim()
        : existingHorse.notes || "";

      const horseObj = {
        registeredName: h.registeredName || "",
        barnName: h.barnName || "",
        breed: h.breed || "",
        colour: h.colour || "",
        age: h.age || null,
        sex: h.sex || "",
        generalInfo: h.generalInfo || "",
        notes: horseNote,
        notesLog: hasIncomingNote
          ? appendNoteIfNew(existingHorse.notesLog, horseNote, req.user)
          : existingHorse.notesLog || [],
        requestedStallSize: h.stallType || "Box",
        documents: {},
      };

      const handleFile = async (field, type) => {
        const key = `horses[${i}][${field}]`;
        // Accept both the indexed field used by the UI and the legacy plain
        // field name. This keeps image replacement working after an existing
        // photo has been removed, even if a client sends `photo` directly.
        const file = fileMap[key] || (i === 0 ? fileMap[field] : null);
        if (!file) return null;

        if (getFileSizeBytes(file) > MAX_FILE_SIZE) {
          const error = new Error(`${field} too large (Max 5MB)`);
          error.status = 400;
          throw error;
        }

        if (!file.buffer && file.path) {
          const fs = require("fs");
          file.buffer = fs.readFileSync(file.path);
        }

        if (file.buffer && isImage(file)) {
          file.buffer =
            field === "photo"
              ? await normalizeHorseImage(file.buffer)
              : await processImage(file);
          if (field === "photo") file.mimetype = "image/jpeg";
        }

        return await uploadToCloudinary(file, type);
      };

      horseObj.photo =
        (await handleFile("photo", "photo")) ||
        normalizeMediaRef(h.photoUrl || h.photo) ||
        existingHorse.photo;

      horseObj.documents.coggins =
        (await handleFile("cogins", "document")) ||
        existingHorse?.documents?.coggins;

      horseObj.documents.healthCertificate =
        (await handleFile("healthCertificate", "document")) ||
        existingHorse?.documents?.healthCertificate;

      horseObj.documents.other =
        (await handleFile("otherDocuments", "document")) ||
        existingHorse?.documents?.other;

      updatedHorses.push(horseObj);
    }

    if (updatedHorses.length > 0) {
      shipment.horses = updatedHorses;
      shipment.numberOfHorses = updatedHorses.length;
    }

    // ===== SAVE =====
    await shipment.save();

    return res.status(200).json({
      success: true,
      message: apiResponse.SHIPMENT_UPDATED_SUCCESSFULLY,
      shipment,
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }

    return res.status(500).json({
      success: false,
      message: err.message || "Server Error",
    });
  } finally {
    await cleanupUploadedFiles(req.files);
  }
};

// ============================================================
// =========== UPDATE PUBLISHED METADATA ONLY ==================
// ============================================================
exports.updateShipmentMetadataByCustomer = async (req, res) => {
  try {
    const shipmentId = req.params.shipmentId;
    const customerId = req.user?._id;

    if (!mongoose.isValidObjectId(shipmentId) || !customerId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_REQUEST,
      });
    }

    const shipment = await CustomerShipment.findOne({
      _id: shipmentId,
      customer: customerId,
    });

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    const editableStatuses = [
      "pending",
      "open_for_offers",
      "assigned",
      "picked",
      "in_transit",
    ];

    if (!shipment.publish && shipment.status === "pending") {
      return res.status(400).json({
        success: false,
        message: apiResponse.USE_FULL_SHIPMENT_EDIT_BEFORE_PUBLISHING,
      });
    }

    if (!editableStatuses.includes(shipment.status)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.DOCUMENTS_AND_NOTES_CAN_NO_LONGER_BE_EDITED,
      });
    }

    const forbiddenFields = [
      "pickupLocation",
      "pickupLat",
      "pickupLng",
      "pickupStartDate",
      "pickupEndDate",
      "deliveryLocation",
      "deliveryLat",
      "deliveryLng",
      "deliveryStartDate",
      "deliveryEndDate",
      "numberOfHorses",
      "publish",
      "status",
      "shipper",
    ];

    const blockedField = forbiddenFields.find((field) => field in req.body);
    if (blockedField) {
      return res.status(400).json({
        success: false,
        message: `Field '${blockedField}' cannot be updated from metadata endpoint`,
      });
    }

    const fileMap = {};
    (req.files || []).forEach((file) => {
      fileMap[file.fieldname] = file;
    });

    let horseData = [];
    try {
      horseData = req.body.horses
        ? Array.isArray(req.body.horses)
          ? req.body.horses
          : JSON.parse(req.body.horses)
        : [];
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_HORSES_DATA,
      });
    }
    if (!Array.isArray(horseData)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_HORSES_DATA,
      });
    }

    if (req.body.additionalInfo !== undefined) {
      const nextAdditionalInfo = String(req.body.additionalInfo || "").trim();
      shipment.additionalInfo = nextAdditionalInfo;
      shipment.additionalInfoLog = appendNoteIfNew(
        shipment.additionalInfoLog,
        nextAdditionalInfo,
        req.user
      );
    }

    const updatedHorses = [];

    for (let i = 0; i < shipment.horses.length; i++) {
      const existingHorse = shipment.horses[i];
      const incomingHorse = horseData[i] || {};
      const horseObj = {
        ...existingHorse.toObject(),
        documents: { ...existingHorse.documents },
      };

      if (incomingHorse.generalInfo !== undefined) {
        horseObj.generalInfo = String(incomingHorse.generalInfo || "");
      }

      if (incomingHorse.notes !== undefined) {
        const nextNote = String(incomingHorse.notes || "").trim();
        horseObj.notes = nextNote;
        horseObj.notesLog = appendNoteIfNew(
          horseObj.notesLog,
          nextNote,
          req.user
        );
      }

      const handleFile = async (field, type) => {
        const key = `horses[${i}][${field}]`;
        const file = fileMap[key] || (i === 0 ? fileMap[field] : null);
        if (!file) return null;
        if (getFileSizeBytes(file) > MAX_FILE_SIZE) {
          const error = new Error(`${field} too large (Max 5MB)`);
          error.status = 400;
          throw error;
        }

        if (!file.buffer && file.path) {
          const fs = require("fs");
          file.buffer = fs.readFileSync(file.path);
        }

        if (file.buffer && isImage(file)) {
          file.buffer =
            field === "photo"
              ? await normalizeHorseImage(file.buffer)
              : await processImage(file);
          if (field === "photo") file.mimetype = "image/jpeg";
        }

        return await uploadToCloudinary(file, type);
      };

      const newCoggins = await handleFile("cogins", "document");
      const newHealth = await handleFile("healthCertificate", "document");
      const newOther = await handleFile("otherDocuments", "document");
      // Keep horse photos separate from certificate/document assets.
      const newPhoto = await handleFile("photo", "photo");

      if (!newPhoto && !existingHorse?.photo?.url) {
        const error = new Error(`Horse ${i + 1} photo is required`);
        error.status = 400;
        throw error;
      }

      if (newCoggins) horseObj.documents.coggins = newCoggins;
      if (newHealth) horseObj.documents.healthCertificate = newHealth;
      if (newOther) horseObj.documents.other = newOther;
      if (newPhoto) horseObj.photo = newPhoto;

      updatedHorses.push(horseObj);
    }

    shipment.horses = updatedHorses;
    await shipment.save();

    return res.status(200).json({
      success: true,
      message: apiResponse.DOCUMENTS_AND_NOTES_UPDATED_SUCCESSFULLY,
      shipment,
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    return res.status(500).json({
      success: false,
      message: err.message || "Server Error",
    });
  } finally {
    await cleanupUploadedFiles(req.files);
  }
};
// GET /api/shipments/:id

exports.getSingleShipmentForMap = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_SHIPMENT_ID,
      });
    }

    const shipment = await CustomerShipment.findOne({
      _id: req.params.id,
      customer: req.user._id,
    })
      .select("_id shipmentCode pickupCoords deliveryCoords status")
      .lean();

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    return res.status(200).json({
      success: true,
      shipment: {
        id: shipment._id,
        code: shipment.shipmentCode,
        status: shipment.status,
        pickup: shipment.pickupCoords,
        delivery: shipment.deliveryCoords,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: apiResponse.SERVER_ERROR,
    });
  }
};

// ============================================================
// ===================== PUBLISH SHIPMENT =====================
// ============================================================
const logoUrl = `${process.env.BACKEND_URL}/assets/logo.png`;
const FRONTEND_URL = getFrontendUrl();

const ENCRYPTION_KEY =
  process.env.EMAIL_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY;
const IV_LENGTH = 16;

const encryptEmail = (email) => {
  try {

    if (!email || typeof email !== "string") {
      throw new Error("Invalid email for encryption");
    }

    if (!ENCRYPTION_KEY) {
      throw new Error("ENCRYPTION_KEY is missing in env");
    }

    if (ENCRYPTION_KEY.length !== 64) {
      throw new Error(
        "ENCRYPTION_KEY must be 64 hex characters (32 bytes for AES-256)"
      );
    }

    const iv = crypto.randomBytes(IV_LENGTH);

    const cipher = crypto.createCipheriv(
      "aes-256-cbc",
      Buffer.from(ENCRYPTION_KEY, "hex"),
      iv
    );

    let encrypted = cipher.update(email, "utf8", "hex");
    encrypted += cipher.final("hex");

    const finalData = iv.toString("hex") + ":" + encrypted;

    return finalData;
  } catch (err) {
    
    throw err;
  }
};
// ---------------- EMAIL FUNCTION ----------------
const formatShipmentEmailDate = (dateValue) => {
  if (!dateValue) return "N/A";
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) return "N/A";

  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
};

const formatShipmentEmailDateRange = (range, fallbackDate) => {
  const start = range?.start || fallbackDate;
  const end = range?.end || fallbackDate;

  if (!start && !end) return "N/A";

  const startText = formatShipmentEmailDate(start);
  const endText = formatShipmentEmailDate(end);

  if (startText === "N/A") return endText;
  if (endText === "N/A" || startText === endText) return startText;
  return `${startText} - ${endText}`;
};

const sendRecipientInviteEmail = async ({
  email,
  shipment,
  customerName,
  link, // receive link from publishShipment
}) => {
  try {

    if (!email || typeof email !== "string") {
      throw new Error("Invalid email");
    }

    if (!link) {
      throw new Error("Invite link is missing");
    }

    const signupUrl = buildFrontendUrl("/signup");
    const html = baseTemplate({
      title: "Shipment Invitation",
      preheader: `${customerName} has invited you to track a shipment.`,
      buttonText: "View Shipment",
      buttonUrl: link,
      body: `
        <p style="margin:0;"><strong>${escapeHtml(
          customerName
        )}</strong> has invited you to track a shipment.</p>
        ${detailTable([
          { label: "Shipment Code", value: escapeHtml(shipment.shipmentCode || "N/A") },
          { label: "Pickup", value: escapeHtml(shipment.pickupLocation || "N/A") },
          { label: "Delivery", value: escapeHtml(shipment.deliveryLocation || "N/A") },
          {
            label: "Pickup Date",
            value: escapeHtml(
              formatShipmentEmailDateRange(
                shipment.pickupDateRange,
                shipment.pickupDate
              )
            ),
          },
          {
            label: "Delivery Date",
            value: escapeHtml(
              formatShipmentEmailDateRange(
                shipment.deliveryDateRange,
                shipment.deliveryDate
              )
            ),
          },
        ])}
      `,
      note: `Link expires in 24 hours. To track more shipments, please <a href="${signupUrl}" style="color:#0057c2;text-decoration:underline;">sign up</a>.`,
    });

    await sendEmail({
      to: email,
      subject: `Shipment Invite from ${customerName}`,
      html,
    });
  } catch (err) {
    
  }
};

// ---------------- PUBLISH SHIPMENT ----------------
exports.publishShipment = async (req, res) => {
  try {
    const { shipmentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res.status(400).json({ message: apiResponse.INVALID_SHIPMENT_ID });
    }

    const shipment = await CustomerShipment.findOne({
      _id: shipmentId,
      customer: req.user._id,
    });

    if (!shipment) {
      return res.status(404).json({ message: apiResponse.SHIPMENT_NOT_FOUND });
    }

    if (shipment.publish) {
      return res.status(400).json({ message: apiResponse.SHIPMENT_ALREADY_PUBLISHED });
    }

    // ---------------- PUBLISH SHIPMENT ----------------
    shipment.publish = true;
    shipment.status = "open_for_offers";
    shipment.publishedAt = new Date();

    // ---------------- RECIPIENT LOGIC ----------------

    if (
      shipment.recipientEmail &&
      typeof shipment.recipientEmail === "string"
    ) {
      const recipientEmails = [...new Set(shipment.recipientEmail.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean))];
      if (!recipientEmails.length || recipientEmails.some((email) => !/^\S+@\S+\.\S+$/.test(email))) {
        return res.status(400).json({
          success: false,
          message: "Invalid recipient email",
        });
      }

      // generate unique invite token
      const token = crypto.randomBytes(20).toString("hex");
      shipment.inviteToken = token;
      shipment.inviteTokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

      // link recipient to existing user if present
      const existingUser = await Customer.findOne({ email: recipientEmails[0] });

      if (existingUser) {
        shipment.recipientUser = existingUser._id;
      } else {
      }

      // send invite email once
      if (!shipment.recipientInviteSent) {
        for (const normalizedEmail of recipientEmails) {
          const encryptedEmail = encodeURIComponent(encryptEmail(normalizedEmail));
          const link = buildFrontendUrl(`/invite/${token}?e=${encryptedEmail}`);
          await sendRecipientInviteEmail({ email: normalizedEmail, shipment, customerName: req.user.name || "Customer", link });
        }

        shipment.recipientInviteSent = true;
      } else {
      }
    } else {
    }

    await shipment.save();

    res.json({
      success: true,
      message: apiResponse.SHIPMENT_PUBLISHED_SUCCESSFULLY,
      shipment,
    });
  } catch (err) {
    
    res.status(500).json({
      message: err.message || "Server error",
    });
  }
};

// ============================================================
// ===================== DELETE SHIPMENT ======================
// ============================================================
exports.deleteShipment = async (req, res) => {
  try {
    const shipment = await exports.fetchShipmentById(
      req.params.shipmentId,
      req.user._id
    );
    if (!shipment)
      return res
        .status(404)
        .json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND });

    if (shipment.publish) {
      
      return res.status(400).json({
        success: false,
        message: apiResponse.PUBLISHED_SHIPMENT_CANNOT_BE_DELETED,
      });
    }

    const mediaIds = shipment.horses.flatMap((horse) => [
      horse.photo?.public_id,
      horse.documents?.coggins?.public_id,
      horse.documents?.healthCertificate?.public_id,
      horse.documents?.other?.public_id,
    ]).filter(Boolean);
    await Promise.all(mediaIds.map(deleteFromCloudinary));

    await shipment.deleteOne();

    res
      .status(200)
      .json({ success: true, message: apiResponse.SHIPMENT_DELETED_SUCCESSFULLY });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ============================================================
// ===================== UPDATE LOCATION ======================
// ============================================================
exports.updateShipmentLocation = async (req, res) => {
  try {
    const { latitude, longitude } = req.body;
    if (
      latitude === undefined ||
      latitude === null ||
      String(latitude).trim() === "" ||
      longitude === undefined ||
      longitude === null ||
      String(longitude).trim() === ""
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid latitude and longitude are required",
      });
    }
    const parsedLatitude = Number(latitude);
    const parsedLongitude = Number(longitude);
    if (
      !Number.isFinite(parsedLatitude) ||
      parsedLatitude < -90 ||
      parsedLatitude > 90 ||
      !Number.isFinite(parsedLongitude) ||
      parsedLongitude < -180 ||
      parsedLongitude > 180
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid latitude and longitude are required",
      });
    }
    if (!mongoose.isValidObjectId(req.params.shipmentId)) {
      return res.status(400).json({
        success: false,
        message: apiResponse.INVALID_SHIPMENT_ID,
      });
    }

    const newLocation = {
      latitude: parsedLatitude,
      longitude: parsedLongitude,
      updatedAt: new Date(),
    };
    const shipment = await CustomerShipment.findOneAndUpdate(
      { _id: req.params.shipmentId, customer: req.user._id },
      {
        $set: { currentLocation: newLocation },
        $push: { locationHistory: newLocation },
      },
      { new: true, runValidators: true }
    ).select("currentLocation");

    if (!shipment) {
      return res
        .status(404)
        .json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND });
    }
    res
      .status(200)
      .json({ success: true, currentLocation: shipment.currentLocation });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ============================================================
// ===================== NOTIFY ACCEPTED ======================
// ============================================================
exports.notifyShipmentAccepted = async (shipmentId, shipperName) => {
  try {
    const shipment = await CustomerShipment.findById(shipmentId);
    if (!shipment) return;

    const notif = await CustomerNotification.findOne({
      user: shipment.customer,
    });
    if (!notif?.subscription || !notif.settings.shipmentUpdates) return;

    const payload = JSON.stringify({
      title: "Shipment Accepted",
      body: `Shipment ${shipment.shipmentCode} accepted by ${shipperName}`,
      type: "shipment_update",
    });

    await webpush.sendNotification(notif.subscription, payload);
  } catch (err) {
    
  }
};

// ============================================================
// ===================== GET AVAILABLE SHIPMENTS ==============
// ============================================================
exports.getAvailableShipments = async (req, res) => {
  try {
    const shipments = await CustomerShipment.find({
      publish: true,
      status: "open_for_offers",
      shipper: null,
    })
      .populate("customer", "name phone")
      .sort({ publishedAt: -1 });
    res.status(200).json({ success: true, shipments });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR });
  }
};
