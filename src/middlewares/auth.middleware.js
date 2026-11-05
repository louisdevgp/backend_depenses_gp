const prisma = require("../config/prisma");
const { verifyAccessToken } = require("../services/token.services");

function isAllowedWhenPasswordChangeRequired(req) {
  const url = String(req.originalUrl || "");
  // allow: password change endpoint + fetching current user identity
  if (url.startsWith("/api/auth/change-password")) return true;
  if (url.startsWith("/api/users/me")) return true;
  return false;
}

// Un JWT reste valide jusqu'à expiration : on revérifie que le compte est toujours actif.
// Cache court pour éviter une requête par appel ; une désactivation prend effet en <= 30 s.
const ACCOUNT_STATUS_TTL_MS = 30 * 1000;
const accountStatusCache = new Map(); // userId -> { active, expiresAt }

async function isAccountActive(userId) {
  const id = Number(userId);
  if (!Number.isFinite(id) || id <= 0) return false;

  const now = Date.now();
  const cached = accountStatusCache.get(id);
  if (cached && cached.expiresAt > now) return cached.active;

  const user = await prisma.users.findUnique({
    where: { id },
    select: { is_active: true, deleted_at: true },
  });
  const active = Boolean(user && user.is_active && !user.deleted_at);
  accountStatusCache.set(id, { active, expiresAt: now + ACCOUNT_STATUS_TTL_MS });
  if (accountStatusCache.size > 5000) accountStatusCache.clear();
  return active;
}

function invalidateAccountStatus(userId) {
  accountStatusCache.delete(Number(userId));
}

async function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const [type, token] = header.split(" ");

  if (type !== "Bearer" || !token) {
    return res.status(401).json({ message: "Unauthorized: missing Bearer token" });
  }

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    return res.status(401).json({ message: "Unauthorized: invalid/expired token" });
  }

  try {
    if (!(await isAccountActive(payload?.userId))) {
      return res.status(401).json({ message: "Unauthorized: account disabled" });
    }
  } catch (err) {
    return next(err);
  }

  // payload: { userId, email, mustChangePassword }
  req.user = payload;

  if (payload?.mustChangePassword && !isAllowedWhenPasswordChangeRequired(req)) {
    return res.status(403).json({
      message: "PASSWORD_CHANGE_REQUIRED",
    });
  }

  return next();
}

module.exports = authMiddleware;
module.exports.invalidateAccountStatus = invalidateAccountStatus;
