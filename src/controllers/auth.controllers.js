const authService = require("../services/auth.services");
const { created, ok } = require("../utils/response");

async function login(req, res) {
  try {
    const { body } = req.validated;
    const result = await authService.login(body);
    return ok(res, result, "Login success");
  } catch (e) {
    console.error("Error in login:", e);
    if (e.message === "INVALID_CREDENTIALS") {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    if (e.message === "USER_DISABLED") {
      return res.status(403).json({ success: false, message: "User disabled" });
    }
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

async function forgotPassword(req, res) {
  try {
    const { body } = req.validated;
    const result = await authService.forgotPassword(body);
    return ok(res, result, "If the email exists, instructions were sent.");
  } catch {
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

async function resetPassword(req, res) {
  try {
    const { body } = req.validated;
    const result = await authService.resetPassword(body);
    return ok(res, result, "Password updated");
  } catch (e) {
    if (e.message === "INVALID_RESET_TOKEN") {
      return res.status(400).json({ success: false, message: "Lien invalide ou expiré" });
    }
    console.error("Error in resetPassword:", e);
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

async function changePassword(req, res) {
  try {
    const { body } = req.validated;
    const result = await authService.changePassword(req.user.userId, body);
    return ok(res, result, "Password changed");
  } catch (e) {
    if (e.message === "INVALID_OLD_PASSWORD") {
      return res.status(400).json({ success: false, message: "Ancien mot de passe incorrect" });
    }
    if (e.message === "USER_DISABLED") {
      return res.status(403).json({ success: false, message: "User disabled" });
    }
    if (e.message === "USER_NOT_FOUND") {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

module.exports = { login, forgotPassword, resetPassword, changePassword };
