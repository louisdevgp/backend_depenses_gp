const router = require("express").Router();
const validate = require("../middlewares/validate.middleware");
const ctrl = require("../controllers/auth.controllers");
const otpCtrl = require("../controllers/otp.controllers");
const v = require("../validators/auth.validators");
const auth = require("../middlewares/auth.middleware");
const { loginLimiter, passwordResetLimiter, otpVerifyLimiter } = require("../middlewares/rateLimit.middleware");

// Pas d'inscription publique : les comptes sont créés par un administrateur (POST /api/users).
router.post("/login", loginLimiter, validate(v.loginSchema), ctrl.login);
router.post("/forgot-password", passwordResetLimiter, validate(v.forgotPasswordSchema), ctrl.forgotPassword);
router.post("/reset-password", passwordResetLimiter, validate(v.resetPasswordSchema), ctrl.resetPassword);

// Authenticated password change (used for first-login enforcement too)
router.patch("/change-password", auth, validate(v.changePasswordSchema), ctrl.changePassword);

// OTP hebdomadaire (requis avant toute signature Firma)
router.post("/otp/request", auth, otpCtrl.requestOtp);
router.post("/otp/verify", auth, otpVerifyLimiter, otpCtrl.verifyOtp);

module.exports = router;
