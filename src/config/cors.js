// Origines autorisées (navigateur) : CORS_ORIGINS="https://a,https://b" sinon FRONTEND_URL.
// Sans configuration, on reste ouvert (comportement historique) — signalé par securityCheck.

function normalizeOrigin(value) {
  return String(value || "").trim().replace(/\/+$/, "").toLowerCase();
}

const DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4173"];

function allowedOrigins() {
  const raw = process.env.CORS_ORIGINS || process.env.FRONTEND_URL || "";
  const list = raw
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);
  const isProd = String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
  // En dev, le navigateur envoie "localhost" même si FRONTEND_URL vaut 0.0.0.0 ou une IP LAN.
  if (!isProd && list.length) list.push(...DEV_ORIGINS);
  return list;
}

// Fonction `origin` compatible avec le paquet cors et Socket.IO.
function corsOrigin(origin, callback) {
  const list = allowedOrigins();
  // Pas d'en-tête Origin = appel serveur à serveur (webhooks Firma, curl, health) : autorisé.
  if (!origin || list.length === 0) return callback(null, true);
  if (list.includes(normalizeOrigin(origin))) return callback(null, true);
  return callback(null, false);
}

module.exports = { corsOrigin, allowedOrigins };
