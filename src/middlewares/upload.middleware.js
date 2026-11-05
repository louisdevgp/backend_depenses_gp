const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const UPLOAD_DIR = path.join(process.cwd(), "uploads");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Types acceptés -> extension imposée côté serveur.
// L'extension fournie par le client n'est jamais réutilisée (évite un .html/.svg déguisé).
const ALLOWED_TYPES = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = ALLOWED_TYPES[file.mimetype] || "";
    cb(null, `${Date.now()}-${crypto.randomInt(1e9)}${ext}`);
  },
});

function fileFilter(_req, file, cb) {
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_TYPES, file.mimetype)) {
    return cb(new Error("Type de fichier non autorisé (PDF, PNG, JPEG ou DOCX uniquement)"));
  }
  cb(null, true);
}

module.exports = multer({
  storage,
  fileFilter,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
});
module.exports.ALLOWED_TYPES = ALLOWED_TYPES;
