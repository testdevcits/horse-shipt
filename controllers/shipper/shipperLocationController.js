const { apiResponse } = require("../../responses/api.response");
const Shipper = require("../../models/shipper/shipperModel");

// ===================================================
//  Get Shipper Current Location
// ===================================================
exports.getCurrentLocation = async (req, res) => {
  try {
    // This endpoint only needs one small subdocument. `lean()` avoids
    // constructing a full Mongoose document on every dashboard load.
    const shipper = await Shipper.findById(req.user.id)
      .select({ _id: 1, currentLocation: 1 })
      .lean();

    if (!shipper) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    if (
      !shipper.currentLocation ||
      !shipper.currentLocation.latitude ||
      !shipper.currentLocation.longitude
    ) {
      return res.status(200).json({
        success: true,
        message: apiResponse.NO_LOCATION_DATA_AVAILABLE_YET,
        data: null,
      });
    }

    res.status(200).json({
      success: true,
      message: apiResponse.CURRENT_LOCATION_FETCHED_SUCCESSFULLY,
      data: shipper.currentLocation,
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_FETCH_CURRENT_LOCATION,
    });
  }
};

// ===================================================
//  Add or Update Shipper Current Location
// ===================================================
exports.updateCurrentLocation = async (req, res) => {
  try {
    const { latitude, longitude } = req.body;

    if (!latitude || !longitude) {
      return res.status(400).json({
        success: false,
        message: apiResponse.LATITUDE_AND_LONGITUDE_ARE_REQUIRED,
      });
    }

    const shipper = await Shipper.findByIdAndUpdate(
      req.user.id,
      {
        currentLocation: {
          latitude,
          longitude,
          updatedAt: new Date(),
        },
      },
      { new: true }
    );

    if (!shipper) {
      return res.status(404).json({
        success: false,
        message: apiResponse.SHIPPER_NOT_FOUND,
      });
    }

    // -----------------------------
    // 🔹 Emit live location via Socket.IO
    // -----------------------------
    const io = req.app.get("io");
    io.to(`shipper-${req.user.id}`).emit("location:update", {
      shipperId: req.user.id,
      location: shipper.currentLocation,
    });

    res.status(200).json({
      success: true,
      message: apiResponse.CURRENT_LOCATION_UPDATED_SUCCESSFULLY,
      data: shipper.currentLocation,
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_UPDATE_LOCATION,
    });
  }
};
