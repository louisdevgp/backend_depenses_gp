// Limiteur de débit en mémoire (fenêtre fixe), sans dépendance externe.
// Suffisant pour une instance Node unique ; à remplacer par un store partagé (Redis) si on passe en multi-instance.
// Derrière un reverse proxy, définir TRUST_PROXY (voir app.js) pour que req.ip soit l'IP réelle du client.

function rateLimit({ windowMs, max, keyGenerator, message }) {
  const hits = new Map();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, Math.max(windowMs, 60_000));
  if (typeof sweep.unref === "function") sweep.unref();

  return (req, res, next) => {
    const key = keyGenerator ? keyGenerator(req) : req.ip;
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    if (entry.count > max) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      res.set("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message: message || "Trop de tentatives. Réessayez dans quelques minutes.",
      });
    }
    return next();
  };
}

const normalizeEmail = (req) => String(req.body?.email || "").trim().toLowerCase();

// Connexion : 10 essais / 15 min par couple IP+email (évite de bloquer tout un bureau derrière une même IP).
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `login:${req.ip}:${normalizeEmail(req)}`,
  message: "Trop de tentatives de connexion. Réessayez dans 15 minutes.",
});

// Mot de passe oublié / reset : 5 demandes / 15 min par IP.
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => `pwreset:${req.ip}`,
});

// OTP : 10 vérifications / 15 min par utilisateur (en plus du verrou par code dans otp.services).
const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `otp:${req.user?.userId ?? req.ip}`,
  message: "Trop de tentatives de code. Réessayez dans 15 minutes.",
});

// Uploads : 60 envois / 15 min par utilisateur (incident 2026-12-09). Placé APRÈS auth, AVANT multer.
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `upload:${req.user?.userId ?? req.ip}`,
  message: "Trop d'envois de fichiers. Réessayez dans quelques minutes.",
});

module.exports = { rateLimit, loginLimiter, passwordResetLimiter, otpVerifyLimiter, uploadLimiter };
