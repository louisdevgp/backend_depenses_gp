const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { uploadDir } = require("../config/uploads");
const { detectFileType } = require("../utils/fileSignature");

function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function parsePngDataUrl(dataUrl) {
  const raw = String(dataUrl || "").trim();
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\n\r]+)$/.exec(raw);
  if (!m) {
    const err = new Error("Signature invalide: format attendu data:image/png;base64,...");
    err.statusCode = 400;
    throw err;
  }
  const base64 = m[1].replace(/\s+/g, "");
  const buf = Buffer.from(base64, "base64");
  if (!buf.length) {
    const err = new Error("Signature invalide: image vide");
    err.statusCode = 400;
    throw err;
  }
  // limite raisonnable (signatures => petites images)
  if (buf.length > 1_500_000) {
    const err = new Error("Signature trop lourde");
    err.statusCode = 413;
    throw err;
  }
  // Le contenu doit être réellement un PNG (pas seulement annoncé comme tel).
  if (detectFileType(buf) !== "png") {
    const err = new Error("Signature invalide: le contenu n'est pas une image PNG");
    err.statusCode = 400;
    throw err;
  }
  return buf;
}

function saveSignaturePngDataUrl(dataUrl, { prefix = "sig" } = {}) {
  const buf = parsePngDataUrl(dataUrl);

  const dir = path.join(uploadDir(), "signatures");
  ensureDirSync(dir);

  // Préfixe interne uniquement (jamais une entrée utilisateur), nettoyé par précaution.
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "sig";
  const fileName = `${safePrefix}_${randomUUID()}.png`;
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, buf);

  return {
    url: `/uploads/signatures/${fileName}`,
    fullPath,
    bytes: buf.length,
  };
}

/**
 * Chemin disque d'une URL stockée en base (« /uploads/xxx.pdf », « /uploads/signatures/sig_….png »).
 * Renvoie null si l'URL sort du dossier uploads (« /uploads/../.env », chemins absolus, octets nuls…).
 */
function resolveUploadsPathFromUrl(uploadUrl) {
  const u = String(uploadUrl || "").trim();
  if (!u.startsWith("/uploads/") || u.includes("\0")) return null;
  let rel;
  try {
    rel = decodeURIComponent(u.slice("/uploads/".length));
  } catch {
    return null;
  }
  if (!rel || rel.includes("\0")) return null; // « %00 » décodé, ou dossier racine lui-même
  const root = uploadDir();
  const full = path.resolve(root, rel);
  if (!full.startsWith(root + path.sep)) return null;
  return full;
}

module.exports = {
  saveSignaturePngDataUrl,
  resolveUploadsPathFromUrl,
};
