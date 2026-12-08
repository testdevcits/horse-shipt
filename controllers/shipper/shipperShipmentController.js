const { apiResponse } = require("../../responses/api.response");
const mongoose = require("mongoose");
const axios = require("axios");
const ShipmentQuote = require("../../models/shipper/ShipmentQuote");
const ShipmentInvitation = require("../../models/common/ShipmentInvitation");

// --------------------------- imports ---------------------------
const NodeCache = require("node-cache");
const cache = new NodeCache({ stdTTL: 30 }); // keep opportunity results fresh during active quoting
const ShipperShipment = require("../../models/shipper/ShipperShipment");
const CustomerShipment = require("../../models/customer/CustomerShipment");
const ShipperSettings = require("../../models/shipper/shipperSettingsModel");
const PreferredArea = require("../../models/shipper/shipperPreferredAreaModel");
const { sendShipperEmail } = require("../../utils/shipperMailSend");
const { sendShipperSms } = require("../../utils/shipperSmsSend");
const shipperModel = require("../../models/shipper/shipperModel");
const ShipmentQuestion = require("../../models/common/ShipmentQuestion");

const attachShipperQuestionSummary = async (shipments, shipperId) => {
  const shipmentIds = shipments.map((shipment) => shipment._id);
  if (!shipmentIds.length || !shipperId) return shipments;

  const questionCounts = await ShipmentQuestion.aggregate([
    {
      $match: {
        shipmentId: { $in: shipmentIds },
        shipperId: new mongoose.Types.ObjectId(shipperId),
      },
    },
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
        unreadForShipper: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ["$status", "answered"] },
                  { $eq: ["$readByShipperAt", null] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);

  const summaryByShipment = questionCounts.reduce((acc, item) => {
    acc[item._id.toString()] = {
      total: item.total || 0,
      pending: item.pending || 0,
      answered: item.answered || 0,
      unreadForShipper: item.unreadForShipper || 0,
    };
    return acc;
  }, {});

  return shipments.map((shipment) => ({
    ...shipment,
    questionSummary: summaryByShipment[shipment._id.toString()] || {
      total: 0,
      pending: 0,
      answered: 0,
      unreadForShipper: 0,
    },
  }));
};

/* =========================================================
   GET ALL ASSIGNED SHIPMENTS (FOR SHIPPER DASHBOARD)
========================================================= */
exports.getAssignedShipments = async (req, res) => {
  try {
    const shipperId = req.user._id;

    const shipments = await ShipperShipment.find({ shipper: shipperId })
      .populate({
        path: "shipment",
        populate: { path: "customer", select: "name email phone" },
      })
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, shipments });
  } catch (err) {
    console.error("[GET ASSIGNED SHIPMENTS] Error:", err);
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

/* =========================================================
   GET SINGLE ASSIGNED SHIPMENT BY ID
========================================================= */
exports.getShipmentById = async (req, res) => {
  try {
    const { shipmentId } = req.params;

    const shipment = await CustomerShipment.findById(shipmentId).populate(
      "customer",
      "name email phone"
    );

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPMENT_NOT_FOUND,
      });
    }

    res.status(200).json({ success: true, shipment });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: apiResponse.INVALID_SHIPMENT_ID,
    });
  }
};

exports.streamHorseDocument = async (req, res) => {
  try {
    const { shipmentId, horseIndex, documentType } = req.params;
    const documentFields = ["coggins", "healthCertificate", "other"];
    const index = Number.parseInt(horseIndex, 10);

    if (!Number.isInteger(index) || index < 0 || !documentFields.includes(documentType)) {
      return res.status(400).json({ success: false, message: "Invalid horse document request" });
    }

    const shipment = await CustomerShipment.findById(shipmentId).select("publish shipper horses");
    if (!shipment) {
      return res.status(404).json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND });
    }

    const shipperId = req.user?._id || req.user?.id;
    const isAssignedShipper = shipment.shipper?.toString() === shipperId?.toString();
    const [hasQuote, hasInvitation] = shipperId
      ? await Promise.all([
          ShipmentQuote.exists({ shipment: shipment._id, shipper: shipperId }),
          ShipmentInvitation.exists({ shipment: shipment._id, shipper: shipperId }),
        ])
      : [false, false];
    if (!shipment.publish && !isAssignedShipper && !hasQuote && !hasInvitation) {
      return res.status(403).json({ success: false, message: apiResponse.UNAUTHORIZED });
    }

    const horse = shipment.horses?.[index];
    const document = horse?.documents?.[documentType];
    if (!document?.url) {
      return res.status(404).json({ success: false, message: "Horse document not found" });
    }

    const documentUrl = new URL(document.url);
    if (documentUrl.protocol !== "https:" || documentUrl.hostname !== "res.cloudinary.com") {
      return res.status(400).json({ success: false, message: "Unsupported document source" });
    }

    const upstream = await axios.get(documentUrl.toString(), {
      responseType: "stream",
      timeout: 20000,
      maxRedirects: 3,
    });
    const upstreamContentType = upstream.headers["content-type"] || "";
    const contentType =
      upstreamContentType.startsWith("application/octet-stream") &&
      documentUrl.pathname.toLowerCase().endsWith(".pdf")
        ? "application/pdf"
        : upstreamContentType || "application/pdf";
    if (!contentType.startsWith("application/pdf") && !contentType.startsWith("image/")) {
      upstream.data.destroy();
      return res.status(415).json({ success: false, message: "Unsupported document type" });
    }

    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", 'inline; filename="horse-document.pdf"');
    res.setHeader("Cache-Control", "private, no-store");
    upstream.data.on("error", (error) => {
      console.error("[HORSE DOCUMENT STREAM ERROR]", error.message);
      if (!res.headersSent) res.status(502);
      res.end();
    });
    upstream.data.pipe(res);
  } catch (error) {
    if (error.response?.status === 404) {
      return res.status(404).json({ success: false, message: "Horse document not found" });
    }
    console.error("[HORSE DOCUMENT STREAM ERROR]", error.message);
    if (!res.headersSent) {
      return res.status(502).json({ success: false, message: "Could not load horse document" });
    }
    res.end();
  }
};

/* =========================================================
   GET AVAILABLE SHIPMENTS (MARKETPLACE)
========================================================= */

// Utility function for distance calculation
function toRad(value) {
  return (value * Math.PI) / 180;
}

function toRad(value) {
  return (value * Math.PI) / 180;
}

function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // KM

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

const getShipmentPoint = (coords) => {
  if (!coords) return null;
  const lat = Number(coords.latitude ?? coords.lat);
  const lng = Number(coords.longitude ?? coords.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
};

const getPreferredAreaPoint = (area) => {
  const coords = area?.coordinates?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
};

const getPreferredAreaMatches = (shipment, preferredAreas = []) => {
  const pickup = getShipmentPoint(shipment.pickupCoords);
  const delivery = getShipmentPoint(shipment.deliveryCoords);

  if ((!pickup && !delivery) || !preferredAreas.length) return [];

  return preferredAreas
    .map((area) => {
      const center = getPreferredAreaPoint(area);
      const radiusKm = Number(area.radiusKm || 0);
      if (!center || radiusKm <= 0) return null;

      const pickupDistanceKm = pickup
        ? calculateDistance(center.lat, center.lng, pickup.lat, pickup.lng)
        : null;
      const deliveryDistanceKm = delivery
        ? calculateDistance(center.lat, center.lng, delivery.lat, delivery.lng)
        : null;
      const pickupMatched =
        pickupDistanceKm !== null && pickupDistanceKm <= radiusKm;
      const deliveryMatched =
        deliveryDistanceKm !== null && deliveryDistanceKm <= radiusKm;

      if (!pickupMatched && !deliveryMatched) return null;

      return {
        id: area._id,
        locationName: area.locationName || "Preferred area",
        radiusKm,
        pickupMatched,
        deliveryMatched,
        pickupDistanceKm:
          pickupDistanceKm === null ? null : Number(pickupDistanceKm.toFixed(2)),
        deliveryDistanceKm:
          deliveryDistanceKm === null
            ? null
            : Number(deliveryDistanceKm.toFixed(2)),
      };
    })
    .filter(Boolean);
};

exports.getAvailableShipments = async (req, res) => {
  try {
    const {
      pickupDistance,
      dropoffDistance,
      stallSize,
      minHorses,
      lat,
      lng,
      pickupStart,
      pickupEnd,
      deliveryStart,
      deliveryEnd,
      preferredAreaOnly,
      page: requestedPage,
      limit: requestedLimit,
      search,
    } = req.query;
    const shouldPaginate = requestedPage !== undefined || requestedLimit !== undefined;
    const page = Math.max(1, Number.parseInt(requestedPage, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(requestedLimit, 10) || 10));
    const paginationMeta = (total) => ({
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });

    /* ===============================
       GET SHIPPER LOCATION (FIXED)
    =================================*/
    let shipperLocation = null;

    if (pickupDistance || dropoffDistance) {
      if (lat && lng) {
        shipperLocation = {
          lat: Number(lat),
          lng: Number(lng),
        };
      } else {
        const shipper = await shipperModel.findById(req.user.id);

        if (shipper?.currentLocation) {
          shipperLocation = {
            lat: shipper.currentLocation.latitude,
            lng: shipper.currentLocation.longitude,
          };
        }
      }
    }

    /* ===============================
       CACHE KEY
    =================================*/
    const cacheKey =
      "shipments_" +
      JSON.stringify({
        shipperId: req.user.id,
        pickupDistance,
        dropoffDistance,
        stallSize,
        minHorses,
        lat,
        lng,
        pickupStart,
        pickupEnd,
        deliveryStart,
        deliveryEnd,
        preferredAreaOnly,
        search,
      });

    const cachedData = cache.get(cacheKey);
    if (cachedData) {
      const total = cachedData.length;
      const pageData = shouldPaginate
        ? cachedData.slice((page - 1) * limit, page * limit)
        : cachedData;
      const shipmentsWithFreshQuestions = await attachShipperQuestionSummary(
        pageData,
        req.user.id
      );
      return res.status(200).json({
        success: true,
        shipments: shipmentsWithFreshQuestions,
        ...(shouldPaginate ? { pagination: paginationMeta(total) } : {}),
      });
    }

    /* ===============================
       EXCLUDE ASSIGNED SHIPMENTS
    =================================*/
    const assignedIds = await ShipperShipment.distinct("shipment");

    const availableQuery = {
      publish: true,
      status: { $in: ["pending", "open_for_offers"] },
      _id: { $nin: assignedIds },
      // Public shipments remain visible to everyone; targeted shipments are
      // visible only to the invited shipper.
      $or: [
        { invitedShippers: { $exists: false } },
        { invitedShippers: { $size: 0 } },
        { invitedShippers: { $elemMatch: { shipper: req.user.id, status: { $in: ["pending", "quote_submitted"] } } } },
      ],
    };

    if (minHorses && Number.isFinite(Number(minHorses))) {
      availableQuery.numberOfHorses = { $gte: Number(minHorses) };
    }
    if (stallSize) {
      availableQuery.horses = {
        $elemMatch: { requestedStallSize: stallSize },
      };
    }
    if (pickupStart && pickupEnd) {
      const start = new Date(pickupStart);
      const end = new Date(pickupEnd);
      if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
        availableQuery["pickupDateRange.start"] = { $lte: end };
        availableQuery["pickupDateRange.end"] = { $gte: start };
      }
    }
    if (deliveryStart && deliveryEnd) {
      const start = new Date(deliveryStart);
      const end = new Date(deliveryEnd);
      if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
        availableQuery["deliveryDateRange.start"] = { $lte: end };
        availableQuery["deliveryDateRange.end"] = { $gte: start };
      }
    }

    if (search?.trim() && preferredAreaOnly !== "true") {
      const escapedSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const searchRegex = new RegExp(escapedSearch, "i");
      availableQuery.$or = [
        { shipmentCode: searchRegex },
        { pickupLocation: searchRegex },
        { deliveryLocation: searchRegex },
      ];
    }

    const hasJsFilters = Boolean(
      ((pickupDistance || dropoffDistance) && shipperLocation) ||
        preferredAreaOnly === "true"
    );

    // Keep the unfiltered list fast by paginating before loading shipment details.
    if (shouldPaginate && !hasJsFilters) {
      const [total, pageShipments] = await Promise.all([
        CustomerShipment.countDocuments(availableQuery),
        CustomerShipment.find(availableQuery)
          .populate("customer", "name email phone")
          .select(
            "shipmentCode customer pickupLocation pickupCoords pickupDateRange deliveryLocation deliveryCoords deliveryDateRange horses numberOfHorses additionalInfo publishedAt status"
          )
          .sort({ publishedAt: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
      ]);

      const shipmentsWithDistance = pageShipments.map((shipment) => {
        const pickup = shipment.pickupCoords;
        const delivery = shipment.deliveryCoords;
        const distanceKm = pickup && delivery
          ? calculateDistance(
              pickup.latitude,
              pickup.longitude,
              delivery.latitude,
              delivery.longitude
            )
          : 0;
        return {
          ...shipment,
          estimatedDistance: {
            km: Number(distanceKm.toFixed(2)),
            miles: Number((distanceKm * 0.621371).toFixed(2)),
          },
          matchedPreferredAreas: [],
        };
      });
      const shipmentsWithQuestions = await attachShipperQuestionSummary(
        shipmentsWithDistance,
        req.user.id
      );

      return res.status(200).json({
        success: true,
        shipments: shipmentsWithQuestions,
        pagination: paginationMeta(total),
      });
    }

    /* ===============================
       FETCH SHIPMENTS
    =================================*/
    let shipments = await CustomerShipment.find(availableQuery)
      .populate("customer", "name email phone")
      .select(
        `
        shipmentCode
        pickupLocation
        pickupCoords
        pickupDateRange
        deliveryLocation
        deliveryCoords
        deliveryDateRange
        horses
        numberOfHorses
        additionalInfo
        publishedAt
        status
      `
      )
      .sort({ publishedAt: -1 });

    /* ===============================
       ADD DISTANCE
    =================================*/
    let shipmentsWithDistance = shipments.map((shipment) => {
      const pickup = shipment.pickupCoords;
      const delivery = shipment.deliveryCoords;

      let distanceKm = 0;

      if (pickup && delivery) {
        distanceKm = calculateDistance(
          pickup.latitude,
          pickup.longitude,
          delivery.latitude,
          delivery.longitude
        );
      }

      return {
        ...shipment.toObject(),
        estimatedDistance: {
          km: Number(distanceKm.toFixed(2)),
          miles: Number((distanceKm * 0.621371).toFixed(2)),
        },
      };
    });

    const preferredAreas =
      preferredAreaOnly === "true"
        ? await PreferredArea.find({ shipper: req.user.id }).lean()
        : [];

    /* ===============================
       APPLY FILTERS (UPDATED)
    =================================*/
    shipmentsWithDistance = shipmentsWithDistance.filter((shipment) => {
      let pickupOk = true,
        dropoffOk = true,
        stallOk = true,
        horsesOk = true,
        pickupDateOk = true,
        deliveryDateOk = true,
        preferredAreaOk = true;

      const matchedPreferredAreas = getPreferredAreaMatches(
        shipment,
        preferredAreas
      );

      if (preferredAreaOnly === "true") {
        preferredAreaOk = matchedPreferredAreas.length > 0;
      }

      if (search?.trim()) {
        const term = search.trim().toLowerCase();
        const searchableText = [
          shipment.pickupLocation,
          shipment.deliveryLocation,
          shipment.shipmentCode,
          ...matchedPreferredAreas.map((area) => area.locationName),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!searchableText.includes(term)) return false;
      }

      if (pickupDistance && shipperLocation) {
        const dist = calculateDistance(
          shipperLocation.lat,
          shipperLocation.lng,
          shipment.pickupCoords.latitude,
          shipment.pickupCoords.longitude
        );
        pickupOk = dist <= Number(pickupDistance);
      }

      if (dropoffDistance && shipperLocation) {
        const dist = calculateDistance(
          shipperLocation.lat,
          shipperLocation.lng,
          shipment.deliveryCoords.latitude,
          shipment.deliveryCoords.longitude
        );
        dropoffOk = dist <= Number(dropoffDistance);
      }

      if (stallSize) {
        stallOk = shipment.horses.some(
          (h) => h.requestedStallSize === stallSize
        );
      }

      if (minHorses) {
        horsesOk = shipment.numberOfHorses >= Number(minHorses);
      }

      if (pickupStart && pickupEnd) {
        const start = new Date(pickupStart);
        const end = new Date(pickupEnd);

        pickupDateOk =
          shipment.pickupDateRange?.start <= end &&
          shipment.pickupDateRange?.end >= start;
      }

      if (deliveryStart && deliveryEnd) {
        const start = new Date(deliveryStart);
        const end = new Date(deliveryEnd);

        deliveryDateOk =
          shipment.deliveryDateRange?.start <= end &&
          shipment.deliveryDateRange?.end >= start;
      }

      return (
        pickupOk &&
        dropoffOk &&
        stallOk &&
        horsesOk &&
        pickupDateOk &&
        deliveryDateOk &&
        preferredAreaOk
      );
    }).map((shipment) => ({
      ...shipment,
      matchedPreferredAreas: getPreferredAreaMatches(shipment, preferredAreas),
    }));

    /* ===============================
       CACHE SAVE
    =================================*/
    cache.set(cacheKey, shipmentsWithDistance);

    const total = shipmentsWithDistance.length;
    const responseShipments = shouldPaginate
      ? shipmentsWithDistance.slice((page - 1) * limit, page * limit)
      : shipmentsWithDistance;
    const shipmentsWithQuestions = await attachShipperQuestionSummary(
      responseShipments,
      req.user.id
    );

    res.status(200).json({
      success: true,
      shipments: shipmentsWithQuestions,
      ...(shouldPaginate ? { pagination: paginationMeta(total) } : {}),
    });
  } catch (err) {
    console.error("[GET AVAILABLE SHIPMENTS] Error:", err);
    res.status(500).json({
      success: false,
      message: apiResponse.SERVER_ERROR_2,
    });
  }
};

/* =========================================================
   ACCEPT SHIPMENT
========================================================= */
exports.acceptShipment = async (req, res) => {
  try {
    const shipperId = req.user._id;
    const { shipmentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res
        .status(400)
        .json({ success: false, message: apiResponse.INVALID_SHIPMENT_ID });
    }

    const customerShipment = await CustomerShipment.findById(shipmentId);
    if (!customerShipment)
      return res
        .status(404)
        .json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND });

    if (customerShipment.status !== "open_for_offers") {
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPMENT_IS_NOT_AVAILABLE_FOR_OFFERS,
      });
    }

    const existing = await ShipperShipment.findOne({ shipment: shipmentId });
    if (existing)
      return res.status(400).json({
        success: false,
        message: apiResponse.SHIPMENT_ALREADY_ACCEPTED_BY_ANOTHER_SHIPPER,
      });

    const shipperShipment = await ShipperShipment.create({
      shipper: shipperId,
      shipment: shipmentId,
      status: "assigned",
    });

    customerShipment.status = "assigned";
    customerShipment.shipper = shipperId;
    await customerShipment.save();

    const settings = await ShipperSettings.findOne({ shipperId });
    if (settings?.notifications?.shipment) {
      const msg = `New shipment assigned.\nPickup: ${customerShipment.pickupLocation}\nDelivery: ${customerShipment.deliveryLocation}`;
      if (settings.notifications.shipment.email)
        await sendShipperEmail(shipperId, "Shipment Assigned", msg);
      if (settings.notifications.shipment.sms)
        await sendShipperSms(shipperId, msg);
    }

    res.status(200).json({
      success: true,
      message: apiResponse.SHIPMENT_ACCEPTED_SUCCESSFULLY,
      shipperShipment,
    });
  } catch (err) {
    console.error("[ACCEPT SHIPMENT] Error:", err);
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

/* =========================================================
   UPDATE SHIPMENT STATUS
========================================================= */
exports.updateShipmentStatus = async (req, res) => {
  try {
    const shipperId = req.user._id;
    const { shipmentId } = req.params;
    const { status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res
        .status(400)
        .json({ success: false, message: apiResponse.INVALID_SHIPMENT_ID });
    }

    const shipperShipment = await ShipperShipment.findOne({
      _id: shipmentId,
      shipper: shipperId,
    });
    if (!shipperShipment)
      return res
        .status(404)
        .json({ success: false, message: apiResponse.SHIPMENT_NOT_FOUND });

    shipperShipment.status = status;
    await shipperShipment.save();

    const customerShipment = await CustomerShipment.findById(
      shipperShipment.shipment
    );
    if (customerShipment) {
      customerShipment.status = status;
      await customerShipment.save();
    }

    res.status(200).json({ success: true, shipment: shipperShipment });
  } catch (err) {
    console.error("[UPDATE SHIPMENT STATUS] Error:", err);
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// controllers/shipper/shipperShipmentController.js

function toRad(value) {
  return (value * Math.PI) / 180;
}

function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius KM

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

exports.getAllPublishedShipmentsForMap = async (req, res) => {
  try {

    /* ===============================
       Pagination Params
    =================================*/

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;

    const skip = (page - 1) * limit;

    /* ===============================
       Get Assigned Shipments
    =================================*/

    const assignedShipments = await ShipperShipment.find({}, "shipment").lean();

    const assignedIds = assignedShipments.map((s) => s.shipment);

    /* ===============================
       Fetch Available Shipments
    =================================*/

    const shipments = await CustomerShipment.find({
      publish: true,
      status: { $in: ["pending", "open_for_offers"] },
      _id: { $nin: assignedIds },
    })
      .select(
        "_id shipmentCode pickupLocation pickupCoords deliveryLocation deliveryCoords status publishedAt"
      )
      .sort({ publishedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    /* ===============================
       Count Total Documents
    =================================*/

    const total = await CustomerShipment.countDocuments({
      publish: true,
      status: { $in: ["pending", "open_for_offers"] },
      _id: { $nin: assignedIds },
    });

    /* ===============================
       Enrich Shipment Response
    =================================*/

    const enrichedShipments = shipments.map((s) => {
      let distanceKm = 0;
      let distanceMiles = 0;
      let estimatedDurationHours = 0;

      const pickup = s.pickupCoords;
      const delivery = s.deliveryCoords;

      if (
        pickup?.latitude &&
        pickup?.longitude &&
        delivery?.latitude &&
        delivery?.longitude
      ) {
        distanceKm = calculateDistance(
          pickup.latitude,
          pickup.longitude,
          delivery.latitude,
          delivery.longitude
        );

        distanceMiles = distanceKm * 0.621371;

        estimatedDurationHours = distanceKm / 60;
      }

      return {
        _id: s._id,
        shipmentCode: s.shipmentCode,
        pickupLocation: s.pickupLocation,
        deliveryLocation: s.deliveryLocation,
        status: s.status,

        pickupCoords: pickup
          ? {
              lat: pickup.latitude,
              lng: pickup.longitude,
            }
          : null,

        deliveryCoords: delivery
          ? {
              lat: delivery.latitude,
              lng: delivery.longitude,
            }
          : null,

        estimatedDistance: {
          km: Number(distanceKm.toFixed(2)),
          miles: Number(distanceMiles.toFixed(2)),
        },

        estimatedDuration: Number(estimatedDurationHours.toFixed(2)),
      };
    });

    /* ===============================
       Response
    =================================*/

    return res.status(200).json({
      success: true,
      count: enrichedShipments.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      shipments: enrichedShipments,
    });
  } catch (error) {
    console.error("[SHIPPER MAP] Error:", error);

    return res.status(500).json({
      success: false,
      message: apiResponse.SERVER_ERROR_WHILE_FETCHING_SHIPMENTS_FOR_MAP,
    });
  }
};
