const { apiResponse } = require("../../responses/api.response");
const axios = require("axios");
const ShipperVehicle = require("../../models/shipper/ShipperVehicle");
const ShipperSettings = require("../../models/shipper/shipperSettingsModel");
const Driver = require("../../models/shipper/Driver");
const Shipper = require("../../models/shipper/shipperModel");
const ShipmentQuote = require("../../models/shipper/ShipmentQuote");

const { VEHICLE_MESSAGES } = require("../../utils/response/vehicleMessages");

const { sendShipperEmail } = require("../../utils/shipperMailSend");
const { sendShipperSms } = require("../../utils/shipperSmsSend");

const cloudinary = require("../../config/cloudinary");

const VEHICLE_IMAGE_TRANSFORMATION = [
  {
    width: 1600,
    height: 1200,
    crop: "pad",
    background: "rgb:e9e3d7",
    quality: "auto",
    fetch_format: "auto",
  },
];

const getVehicleImageUrl = (image) => {
  if (!image?.public_id) return image?.url || "";
  return cloudinary.url(image.public_id, {
    secure: true,
    transformation: VEHICLE_IMAGE_TRANSFORMATION,
  });
};

const normalizeVehicleImages = (images = []) =>
  images.map((image) => {
    const imageData = typeof image.toObject === "function" ? image.toObject() : image;
    return { ...imageData, url: getVehicleImageUrl(imageData) };
  });

// ====================================================
// ADD VEHICLE
// ====================================================
exports.addVehicle = async (req, res) => {
  try {
    const shipperId = req.user._id;

    const {
      vehicleType,
      vehicleNumber,
      trailerType,
      numberOfStalls,
      stallSize,
      notes,
      vinNumber,
    } = req.body;

    const parsedStalls = Number(numberOfStalls);
    if (!vehicleType || !vehicleNumber || !Number.isInteger(parsedStalls) || parsedStalls < 1 || parsedStalls > 99 || !stallSize) {
      return res.status(400).json({
        success: false,
        message: VEHICLE_MESSAGES.REQUIRED_FIELDS,
      });
    }

    const existingVehicle = await ShipperVehicle.findOne({
      vehicleNumber: vehicleNumber.trim().toUpperCase(),
    });

    if (existingVehicle) {
      return res.status(409).json({
        success: false,
        message: VEHICLE_MESSAGES.VEHICLE_ALREADY_EXISTS,
      });
    }

    if (vinNumber) {
      const vinExists = await ShipperVehicle.findOne({
        vinNumber: vinNumber.trim().toUpperCase(),
      });

      if (vinExists) {
        return res.status(409).json({
          success: false,
          message: VEHICLE_MESSAGES.VIN_ALREADY_EXISTS,
        });
      }
    }

    // ===== Upload Images =====
    let imageArray = [];

    if (req.files?.length) {
      for (const file of req.files) {
        const result = await cloudinary.uploader.upload(file.path, {
          folder: "shipper_vehicles",
          transformation: VEHICLE_IMAGE_TRANSFORMATION,
        });

        imageArray.push({
          public_id: result.public_id,
          url: getVehicleImageUrl(result),
        });
      }
    }

    // ===== Create Vehicle First (PENDING Verification) =====
    const vehicle = await ShipperVehicle.create({
      shipper: shipperId,
      transportType: "Trucking",
      vehicleType,
      vehicleNumber: vehicleNumber.trim().toUpperCase(),
      trailerType,
      numberOfStalls: parsedStalls,
      stallSize,
      notes,
      vinNumber: vinNumber ? vinNumber.trim().toUpperCase() : null,
      verificationStatus: "PENDING",
      images: imageArray,
    });

    // ===== Async Verification Trigger =====
    if (vinNumber) {
      try {
        verifyVehicleAsync(vehicle._id, vinNumber);
      } catch (err) {
      }
    }

    res.status(201).json({
      success: true,
      message: VEHICLE_MESSAGES.VEHICLE_ADDED,
      vehicle,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: VEHICLE_MESSAGES.VEHICLE_CREATE_ERROR,
    });
  }
};

// ====================================================
// GET VEHICLES
// ====================================================
exports.getMyVehicles = async (req, res) => {
  try {
    const shipperId = req.user._id;

    const vehicles = await ShipperVehicle.find({
      shipper: shipperId,
    })
      .populate("driver", "name email phone isActive")
      .sort({ createdAt: -1 })
      .lean();

    vehicles.forEach((vehicle) => {
      vehicle.images = normalizeVehicleImages(vehicle.images);
    });

    res.status(200).json({
      success: true,
      message: VEHICLE_MESSAGES.VEHICLE_FETCHED,
      vehicles,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: VEHICLE_MESSAGES.VEHICLE_FETCH_ERROR,
    });
  }
};

// ====================================================
// UPDATE VEHICLE
// ====================================================
exports.updateVehicle = async (req, res) => {
  try {
    const { vehicleId } = req.params;
    const shipperId = req.user._id;

    const vehicle = await ShipperVehicle.findOne({
      _id: vehicleId,
      shipper: shipperId,
    });

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: VEHICLE_MESSAGES.VEHICLE_NOT_FOUND,
      });
    }

    const {
      vehicleType,
      vehicleNumber,
      trailerType,
      numberOfStalls,
      stallSize,
      notes,
      vinNumber,
    } = req.body;

    if (vehicleType) vehicle.vehicleType = vehicleType;

    if (vehicleNumber) {
      const exists = await ShipperVehicle.findOne({
        vehicleNumber: vehicleNumber.trim().toUpperCase(),
        _id: { $ne: vehicleId },
      });

      if (exists) {
        return res.status(409).json({
          success: false,
          message: VEHICLE_MESSAGES.VEHICLE_ALREADY_EXISTS,
        });
      }

      vehicle.vehicleNumber = vehicleNumber.trim().toUpperCase();
    }

    if (vinNumber !== undefined) {
      vehicle.vinNumber = vinNumber ? vinNumber.trim().toUpperCase() : null;
    }

    if (trailerType) vehicle.trailerType = trailerType;
    if (numberOfStalls !== undefined) {
      const parsedStalls = Number(numberOfStalls);
      if (!Number.isInteger(parsedStalls) || parsedStalls < 1 || parsedStalls > 99) {
        return res.status(400).json({ success: false, message: "Number of stalls must be a whole number between 1 and 99" });
      }
      vehicle.numberOfStalls = parsedStalls;
    }
    if (stallSize) vehicle.stallSize = stallSize;
    if (notes) vehicle.notes = notes;

    if (req.files?.length) {
      for (const img of vehicle.images) {
        await cloudinary.uploader.destroy(img.public_id);
      }

      let newImages = [];

      for (const file of req.files) {
        const result = await cloudinary.uploader.upload(file.path, {
          folder: "shipper_vehicles",
          transformation: VEHICLE_IMAGE_TRANSFORMATION,
        });

        newImages.push({
          public_id: result.public_id,
          url: getVehicleImageUrl(result),
        });
      }

      vehicle.images = newImages;
    }

    vehicle.verificationStatus = "PENDING";

    vehicle.images = normalizeVehicleImages(vehicle.images);

    await vehicle.save();

    res.status(200).json({
      success: true,
      message: VEHICLE_MESSAGES.VEHICLE_UPDATED,
      vehicle,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: VEHICLE_MESSAGES.VEHICLE_UPDATE_ERROR,
    });
  }
};

// ====================================================
// DELETE VEHICLE
// ====================================================
exports.deleteVehicle = async (req, res) => {
  try {
    const { vehicleId } = req.params;
    const shipperId = req.user._id;

    const vehicle = await ShipperVehicle.findOne({
      _id: vehicleId,
      shipper: shipperId,
    });

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: VEHICLE_MESSAGES.VEHICLE_NOT_FOUND,
      });
    }

    for (const img of vehicle.images) {
      await cloudinary.uploader.destroy(img.public_id);
    }

    await vehicle.deleteOne();

    res.status(200).json({
      success: true,
      message: VEHICLE_MESSAGES.VEHICLE_DELETED,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: VEHICLE_MESSAGES.VEHICLE_DELETE_ERROR,
    });
  }
};

exports.verifyVehicle = async (req, res) => {
  try {
    const { vehicleId } = req.params;

    const vehicle = await ShipperVehicle.findById(vehicleId);

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: apiResponse.VEHICLE_NOT_FOUND,
      });
    }

    if (!vehicle.vinNumber) {
      return res.status(400).json({
        success: false,
        message: apiResponse.VIN_NUMBER_MISSING,
      });
    }

    // External Verification Call
    const response = await axios.get(
      `https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/${vehicle.vinNumber}?format=json`
    );

    const data = response.data?.Results?.[0];

    if (!data) {
      return res.status(400).json({
        success: false,
        message: apiResponse.VERIFICATION_FAILED,
      });
    }

    // Update Database
    vehicle.vinMetaData = data;
    vehicle.manufacturer = data.Make || "";
    vehicle.model = data.Model || "";
    vehicle.modelYear = data.ModelYear || null;
    vehicle.bodyClass = data.BodyClass || "";

    vehicle.verificationStatus = "VERIFIED";

    await vehicle.save();

    res.json({
      success: true,
      message: apiResponse.VEHICLE_VERIFIED_SUCCESSFULLY,
      vehicle,
    });
  } catch (error) {
    

    res.status(500).json({
      success: false,
      message: apiResponse.VERIFICATION_ERROR,
    });
  }
};

// ====================================================
// ASSIGN DRIVER TO VEHICLE
// ====================================================
exports.assignDriverToVehicle = async (req, res) => {
  try {
    const shipperId = req.user._id;
    const { vehicleId, driverId } = req.body;

    // ================= VALIDATION =================
    if (!vehicleId || !driverId) {
      return res.status(400).json({
        success: false,
        message: apiResponse.VEHICLE_ID_AND_DRIVER_ID_ARE_REQUIRED,
      });
    }

    // ================= FIND VEHICLE =================
    const vehicle = await ShipperVehicle.findOne({
      _id: vehicleId,
      shipper: shipperId,
    });

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: apiResponse.VEHICLE_NOT_FOUND,
      });
    }

    // ================= FIND DRIVER =================
    let driver = await Driver.findOne({
      _id: driverId,
      shipper: shipperId,
      isActive: true,
    });

    // A shipper who enabled self-driver mode can be assigned directly to a
    // vehicle using the shipper account id.
    let isSelfDriver = false;
    if (!driver && String(driverId) === String(shipperId)) {
      const selfDriver = await Shipper.findOne({ _id: shipperId, selfDriverEnabled: true }).select("_id name email mobile").lean();
      if (selfDriver) { driver = selfDriver; isSelfDriver = true; }
    }

    if (!driver) {
      return res.status(404).json({
        success: false,
        message: apiResponse.DRIVER_NOT_FOUND_OR_INACTIVE,
      });
    }

    // Saving the vehicle's existing driver is idempotent, even while that
    // driver is handling an active shipment. Only a change of driver is blocked.
    if (String(vehicle.driver || "") === String(driverId)) {
      const currentVehicle = await ShipperVehicle.findById(vehicle._id).populate(
        "driver",
        "name email phone"
      );
      return res.status(200).json({
        success: true,
        message: apiResponse.VEHICLE_AND_DRIVER_ASSIGNED_SUCCESSFULLY,
        vehicle: currentVehicle,
      });
    }

    // ================= DRIVER BUSY CHECK =================
    const activeDriverShipment = await ShipmentQuote.findOne({
      assignedDriver: driverId,
      tripStatus: { $in: ["started", "inTransit"] },
    });

    if (activeDriverShipment) {
      return res.status(400).json({
        success: false,
        message: apiResponse.DRIVER_IS_ALREADY_BUSY_WITH_ANOTHER_SHIPMENT,
      });
    }

    // ================= VEHICLE BUSY CHECK =================
    const activeVehicleShipment = await ShipmentQuote.findOne({
      vehicle: vehicleId,
      tripStatus: { $in: ["started", "inTransit"] },
    });

    if (activeVehicleShipment) {
      return res.status(400).json({
        success: false,
        message: apiResponse.VEHICLE_ALREADY_IN_USE,
      });
    }

    // ================= ASSIGN DRIVER =================
    vehicle.driver = driverId;
    vehicle.driverStatus = "AVAILABLE";

    // ALSO UPDATE DRIVER SIDE (IMPORTANT)
    driver.assignedVehicles = [vehicleId];
    driver.driverStatus = "available";

    await vehicle.save();
    if (!isSelfDriver) await driver.save();

    // Keep an accepted shipment in sync with the driver currently assigned to
    // its vehicle. This prevents chat/driver dashboard from using a stale
    // driver stored on the quote.
    await ShipmentQuote.updateMany(
      { vehicle: vehicleId, status: "accepted", isCancelled: { $ne: true } },
      { $set: { assignedDriver: driverId } }
    );

    // ================= POPULATE DRIVER =================
    const updatedVehicle = await ShipperVehicle.findById(vehicle._id).populate(
      "driver",
      "name email phone"
    );

    // ================= RESPONSE =================
    return res.status(200).json({
      success: true,
      message: apiResponse.DRIVER_ASSIGNED_SUCCESSFULLY,

      vehicle: updatedVehicle,

      driver: {
        id: driver._id,
        name: driver.name,
        email: driver.email,
        phone: driver.phone,
      },
    });
  } catch (err) {
    

    return res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_ASSIGN_DRIVER,
      error: err.message,
    });
  }
};
