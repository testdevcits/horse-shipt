const { apiResponse } = require("../../responses/api.response");
const Customer = require("../../models/customer/customerModel");
const CustomerPayment = require("../../models/customer/CustomerPaymentModel");
const fs = require("fs");
const path = require("path");
const sendCustomerPaymentEmail = require("../../utils/customerPaymentEmail");
const crypto = require("crypto");
const mongoose = require("mongoose");

const cloudinary = require("cloudinary").v2;

const customerPaymentResponse = (payment) => {
  if (!payment) return null;
  const data = payment.toObject ? payment.toObject() : { ...payment };
  const hasSecretKey = Boolean(data.skLive);
  delete data.skLive;
  delete data.otp;
  return { ...data, hasSecretKey };
};

// -----------------------------
// Cloudinary Configuration
// -----------------------------
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// ------------------ Profile Update ------------------
exports.updateCustomerDetails = async (req, res) => {
  try {
    const customer = req.user;

    const { firstName, lastName, phone, locale } = req.body;

    // ----------------- NAME UPDATE -----------------
    if (firstName !== undefined) customer.firstName = firstName;
    if (lastName !== undefined) customer.lastName = lastName;

    if (firstName || lastName) {
      customer.name = `${customer.firstName || ""} ${
        customer.lastName || ""
      }`.trim();
    }

    // ----------------- PHONE UPDATE -----------------
    if (phone !== undefined) {
      let cleanedPhone = phone.toString().trim();

      // Keep leading +, remove spaces, dashes, parentheses and other separators.
      cleanedPhone = cleanedPhone.startsWith("+")
        ? `+${cleanedPhone.slice(1).replace(/\D/g, "")}`
        : cleanedPhone.replace(/\D/g, "");

      // Default bare 10-digit customer numbers to USA, matching the UI.
      if (/^\d{10}$/.test(cleanedPhone)) {
        cleanedPhone = `+1${cleanedPhone}`;
      }

      // validate final format (E.164)
      const phoneRegex = /^\+[1-9]\d{9,14}$/;

      if (!phoneRegex.test(cleanedPhone)) {
        return res.status(400).json({
          success: false,
          message: apiResponse.INVALID_PHONE_NUMBER_FORMAT_USE_VALID_NUMBER,
        });
      }

      customer.phone = cleanedPhone;
      customer.phoneVerified = false;
    }

    // ----------------- LOCALE UPDATE -----------------
    if (locale !== undefined) {
      customer.locale = locale;
    }

    await customer.save();

    const customerData = customer.toObject();
    delete customerData.password;

    res.status(200).json({
      success: true,
      message: apiResponse.PROFILE_DETAILS_UPDATED_SUCCESSFULLY,
      data: customerData,
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_UPDATE_PROFILE_DETAILS,
    });
  }
};

// ------------------ Add or Update Payment (Direct) ------------------
exports.addOrUpdatePayment = async (req, res) => {
  try {
    const userId = req.user._id;
    const { pkLive, skLive, paymentId } = req.body;

    if (!pkLive || !skLive) {
      return res.status(400).json({
        success: false,
        message: apiResponse.PK_LIVE_AND_SK_LIVE_ARE_REQUIRED,
      });
    }

    // Update existing payment
    if (paymentId) {
      if (!mongoose.isValidObjectId(paymentId)) {
        return res.status(400).json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
      }
      const existingPayment = await CustomerPayment.findOne({
        _id: paymentId,
        userId,
        softDeleted: { $ne: true },
      });

      if (!existingPayment) {
        return res.status(404).json({
          success: false,
          message: apiResponse.PAYMENT_NOT_FOUND_FOR_THIS_ID,
        });
      }

      existingPayment.pkLive = pkLive;
      existingPayment.skLive = skLive;
      existingPayment.lastUpdatedByOtp = false;
      await existingPayment.save();

      return res.status(200).json({
        success: true,
        data: customerPaymentResponse(existingPayment),
        message: apiResponse.PAYMENT_UPDATED_SUCCESSFULLY,
      });
    }

    // Create new payment if not exists
    const existingPayment = await CustomerPayment.findOne({
      userId,
      softDeleted: { $ne: true },
    });
    if (existingPayment) {
      return res.status(400).json({
        success: false,
        message: apiResponse.PAYMENT_ALREADY_EXISTS_USE_OTP_TO_UPDATE,
        data: customerPaymentResponse(existingPayment),
      });
    }

    const payment = await CustomerPayment.create({
      userId,
      serviceName: "Stripe",
      pkLive,
      skLive,
      active: true,
      lastUpdatedByOtp: false,
    });

    res.status(201).json({
      success: true,
      data: customerPaymentResponse(payment),
      message: apiResponse.PAYMENT_SETUP_CREATED_SUCCESSFULLY,
    });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ---------------- Get Payment Setup for Logged-in Customer ----------------
exports.getPaymentByUser = async (req, res) => {
  try {
    const payment = await CustomerPayment.findOne({
      userId: req.user._id,
      softDeleted: { $ne: true },
    });
    if (!payment) {
      return res.status(200).json({
        success: true,
        data: null,
        message: apiResponse.NO_PAYMENT_SETUP_FOUND,
      });
    }
    res.status(200).json({ success: true, data: customerPaymentResponse(payment) });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ---------------- Get Payment by ID ----------------
exports.getPaymentById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
    }
    const payment = await CustomerPayment.findOne({
      _id: req.params.id,
      userId: req.user._id,
      softDeleted: { $ne: true },
    });
    if (!payment) {
      return res
        .status(404)
        .json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
    }
    res.status(200).json({ success: true, data: customerPaymentResponse(payment) });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ---------------- Get All Payments (Admin) ----------------
exports.getAllPayments = async (req, res) => {
  try {
    const payments = await CustomerPayment.find().populate(
      "userId",
      "name email"
    );
    res.status(200).json({ success: true, data: payments });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ---------------- Activate / Deactivate Payment ----------------
exports.togglePaymentStatus = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
    }
    const payment = await CustomerPayment.findOne({
      _id: req.params.id,
      userId: req.user._id,
      softDeleted: { $ne: true },
    });
    if (!payment) {
      return res
        .status(404)
        .json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
    }
    payment.active = !payment.active;
    await payment.save();
    res.status(200).json({
      success: true,
      data: customerPaymentResponse(payment),
      message: `Payment has been ${
        payment.active ? "activated" : "deactivated"
      }`,
    });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.SERVER_ERROR_2 });
  }
};

// ---------------- Request OTP for Payment ----------------
exports.requestOtp = async (req, res) => {
  try {
    const userId = req.user._id;
    const { pkLive, skLive } = req.body;

    if (!pkLive || !skLive) {
      return res.status(400).json({
        success: false,
        message: apiResponse.PK_LIVE_AND_SK_LIVE_ARE_REQUIRED_TO_REQUEST_OTP,
      });
    }

    // Generate 6-digit OTP
    const otp = crypto.randomInt(100000, 1000000).toString();

    let payment = await CustomerPayment.findOne({
      userId,
      softDeleted: { $ne: true },
    });

    if (!payment) {
      // Create new payment object
      payment = new CustomerPayment({
        userId,
        serviceName: "Stripe",
        pkLive,
        skLive,
        lastOtpSentAt: new Date(),
        lastUpdatedByOtp: false,
      });
    } else {
      // Update pkLive/skLive for existing payment
      payment.pkLive = pkLive;
      payment.skLive = skLive;
    }

    payment.otp = otp; // save OTP temporarily
    payment.lastOtpSentAt = new Date();
    await payment.save();

    // Send email with OTP
    await sendCustomerPaymentEmail(
      req.user.email,
      "Your OTP for Stripe Payment",
      `Your OTP is: ${otp}`
    );

    res.status(200).json({
      success: true,
      message: apiResponse.OTP_SENT_TO_YOUR_EMAIL,
      paymentId: payment._id, // send paymentId so frontend can verify OTP
    });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.FAILED_TO_SEND_OTP });
  }
};

// ---------------- Verify OTP & Save Payment ----------------
exports.verifyOtp = async (req, res) => {
  try {
    const userId = req.user._id;
    const { paymentId, pkLive, skLive, otp } = req.body;

    if (!paymentId || !pkLive || !skLive || !otp) {
      return res.status(400).json({
        success: false,
        message: apiResponse.PAYMENT_ID_PK_LIVE_SK_LIVE_AND_OTP_ARE_REQUIRED,
      });
    }
    if (!mongoose.isValidObjectId(paymentId)) {
      return res.status(400).json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
    }

    // Trim OTP in case user adds spaces
    const trimmedOtp = otp.toString().trim();

    // Find payment by ID and userId
    const payment = await CustomerPayment.findOne({
      _id: paymentId,
      userId,
      softDeleted: { $ne: true },
    });

    if (!payment) {
      return res
        .status(404)
        .json({ success: false, message: apiResponse.PAYMENT_NOT_FOUND });
    }

    // Check OTP match
    if (!payment.otp || payment.otp !== trimmedOtp) {
      return res.status(400).json({ success: false, message: apiResponse.INVALID_OTP });
    }

    // Optional: check OTP expiration (e.g., 10 minutes)
    const otpAge = (new Date() - payment.lastOtpSentAt) / 1000; // in seconds
    if (otpAge > 600) {
      return res.status(400).json({ success: false, message: apiResponse.OTP_EXPIRED });
    }

    // Save payment
    payment.pkLive = pkLive;
    payment.skLive = skLive;
    payment.lastUpdatedByOtp = true;
    payment.otp = null; // clear OTP
    await payment.save();

    res.status(200).json({
      success: true,
      data: customerPaymentResponse(payment),
      message: apiResponse.PAYMENT_SAVED_SUCCESSFULLY_VIA_OTP,
    });
  } catch (err) {
    
    res.status(500).json({ success: false, message: apiResponse.FAILED_TO_VERIFY_OTP });
  }
};

// -------------------------
// Update Customer Profile Image
// -------------------------
exports.updateCustomerProfileImage = async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: apiResponse.NO_FILE_UPLOADED });
    }

    const customer = req.user; // already authenticated

    // Delete old image from Cloudinary if exists
    if (customer.profileImage?.public_id) {
      await cloudinary.uploader.destroy(customer.profileImage.public_id);
    }

    // Upload new image
    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: "customerProfileImages",
      overwrite: true,
    });

    customer.profileImage = {
      url: result.secure_url,
      public_id: result.public_id,
    };

    await customer.save();

    res.status(200).json({
      success: true,
      message: apiResponse.PROFILE_IMAGE_UPDATED_SUCCESSFULLY,
      profileImage: customer.profileImage,
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_UPLOAD_PROFILE_IMAGE,
    });
  }
};

// ===================================================
// Get Customer Profile
// ===================================================
exports.getCustomerProfile = async (req, res) => {
  try {
    const customer = await Customer.findById(req.user.id)
      .select(
        "uniqueId name email role firstName lastName locale emailVerified " +
          "profileImage profilePicture bannerImage currentLocation isLogin " +
          "phone phoneVerified"
      )
      .lean();

    if (!customer) {
      return res.status(404).json({
        success: false,
        message: apiResponse.CUSTOMER_NOT_FOUND,
      });
    }

    // ================================
    // Profile Image Resolution Priority
    // ================================
    const resolvedProfileImage =
      customer.profileImage?.url ||
      customer.profilePicture ||
      "/images/default_profile.png";

    // ================================
    // Banner Image Resolution
    // ================================
    const resolvedBannerImage =
      customer.bannerImage?.url || "/images/default_banner.png";

    res.status(200).json({
      success: true,
      message: apiResponse.CUSTOMER_PROFILE_FETCHED_SUCCESSFULLY,
      data: {
        uniqueId: customer.uniqueId,
        name: customer.name,
        email: customer.email,
        role: customer.role,
        firstName: customer.firstName,
        lastName: customer.lastName,
        locale: customer.locale || "",
        emailVerified: customer.emailVerified,

        // NEW FIELDS
        phone: customer.phone || null,
        phoneVerified: customer.phoneVerified || false,

        currentLocation: customer.currentLocation || null,
        isLogin: customer.isLogin,
        profileImage: resolvedProfileImage,
        bannerImage: resolvedBannerImage,
      },
    });
  } catch (error) {
    
    res.status(500).json({
      success: false,
      message: apiResponse.FAILED_TO_FETCH_CUSTOMER_PROFILE,
    });
  }
};
