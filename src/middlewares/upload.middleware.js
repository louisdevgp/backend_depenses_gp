// Upload sécurisé (incident 2026-12-09 : un .php avait été déposé dans uploads/ par une requête rejetée en 400).
//
// Déroulé pour chaque requête :
//   1. multer lit les fichiers EN MÉMOIRE (rien n'est écrit sur disque), avec des limites strictes ;
//   2. chaque fichier est vérifié sur trois points : extension d'origine, mimetype annoncé,
//      type réel lu dans les premiers octets (config/uploads.js) ;
//   3. seulement si TOUS les fichiers sont valides, ils sont écrits sous un nom aléatoire
//      (UUID + extension déduite du type réel) ;
//   4. si la réponse finale est une erreur (droits refusés, validation, base de données…),
//      les fichiers écrits pendant la requête sont supprimés : aucun fichier orphelin.
//
// Utilisation (inchangée pour les routes) : router.post("/upload", auth, …, upload.array("files", 10), handler)
// Les contrôleurs reçoivent req.files avec : filename, path, size, mimetype (type réel), originalname (nettoyé).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const {
  ALLOWED_UPLOAD_TYPES,
  FORBIDDEN_EXTENSIONS,
  UPLOAD_LIMITS,
  UPLOAD_MAX_CONCURRENT,
  UPLOAD_MAX_BODY,
  uploadDir,
  typeForExtension,
  mimeMatchesType,
} = require("../config/uploads");
const { detectFileType } = require("../utils/fileSignature");

function uploadError(message, statusCode = 400, code = "UPLOAD_REJECTED") {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Nom d'origine nettoyé (affichage uniquement) : sans chemin, sans caractères de contrôle (C0/C1),
 * sans caractères invisibles ni de sens d'écriture (« rapport\u202Egnp.pdf » affiché « rapportfdp.png »), 255 max.
 */
function cleanOriginalName(name) {
  const base = path.basename(String(name || "").normalize("NFC").replace(/\\/g, "/"));
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF<>:"|?*]/g, "_")
    .trim();
  // Array.from : coupe par caractère (un emoji n'est jamais tronqué en moitié invalide).
  return Array.from(cleaned || "fichier").slice(0, 255).join("");
}

/**
 * Vérifie le nom d'origine : une extension autorisée, aucune extension interdite (même en position
 * intermédiaire), pas de double extension « connue » (facture.pdf.php, image.jpg.pdf), pas de fichier sans extension.
 * Renvoie le type attendu (clé de ALLOWED_UPLOAD_TYPES).
 */
function checkFileName(originalname) {
  const base = cleanOriginalName(originalname).toLowerCase();
  const parts = base.split(".");
  if (parts.length < 2 || !parts[parts.length - 1]) {
    throw uploadError("Fichier refusé : nom sans extension.", 415, "UPLOAD_NO_EXTENSION");
  }
  const segments = parts.slice(1).map((s) => s.trim());
  if (segments.some((s) => FORBIDDEN_EXTENSIONS.has(s))) {
    throw uploadError("Fichier refusé : type de fichier interdit.", 415, "UPLOAD_FORBIDDEN_TYPE");
  }
  const knownSegments = segments.filter((s) => typeForExtension(s));
  if (knownSegments.length > 1) {
    throw uploadError("Fichier refusé : double extension.", 415, "UPLOAD_DOUBLE_EXTENSION");
  }
  const type = typeForExtension(segments[segments.length - 1]);
  if (!type) {
    throw uploadError("Fichier refusé : seuls les formats PDF, JPEG, PNG et DOCX sont acceptés.", 415, "UPLOAD_TYPE_NOT_ALLOWED");
  }
  return type;
}

// Contrôle rapide pendant la lecture (évite de garder en mémoire un fichier déjà refusable).
function fileFilter(_req, file, cb) {
  try {
    const type = checkFileName(file.originalname);
    if (!mimeMatchesType(file.mimetype, type)) {
      throw uploadError("Fichier refusé : le type annoncé ne correspond pas à l'extension.", 415, "UPLOAD_MIME_MISMATCH");
    }
    cb(null, true);
  } catch (err) {
    cb(err);
  }
}

const memoryUpload = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: UPLOAD_LIMITS,
  defParamCharset: "utf8", // les navigateurs envoient le nom en UTF-8 (sinon « Ã© » au lieu de « é »)
});

function purgeUploaded(req) {
  const paths = req._uploadedPaths || [];
  req._uploadedPaths = [];
  return Promise.all(paths.map((p) => fs.promises.unlink(p).catch(() => {})));
}

/**
 * Supprime les fichiers écrits pendant la requête si la réponse finale est une erreur.
 * La décision est prise quand le contrôleur termine la réponse (res.end) : cela fonctionne même si
 * le client a coupé la connexion (dans ce cas l'événement 'finish' n'est jamais émis).
 */
function registerCleanup(req, res) {
  if (req._uploadCleanupRegistered) return;
  req._uploadCleanupRegistered = true;
  const originalEnd = res.end;
  res.end = function endWithUploadCleanup(...args) {
    if (res.statusCode >= 400) purgeUploaded(req);
    return originalEnd.apply(this, args);
  };
}

// Envois en cours (memoryStorage : chaque envoi peut occuper jusqu'à UPLOAD_MAX_BODY en mémoire).
let uploadsInFlight = 0;
// Par utilisateur : un seul compte ne peut pas occuper toutes les places avec des envois lents.
const UPLOAD_MAX_PER_USER = 2;
const inFlightByUser = new Map();
// Lecture du corps : 2 minutes maximum (nginx transmet le corps déjà reçu en entier, donc en quelques secondes).
const UPLOAD_TIMEOUT_MS = 120_000;

/** Refuse avant lecture du corps : taille annoncée absente ou trop grande, serveur saturé. Renvoie true si refusé. */
function rejectBeforeReading(req, res) {
  const len = Number(req.headers["content-length"]);
  if (!req.headers["content-length"] || !Number.isFinite(len)) {
    res.status(411).json({ success: false, code: "UPLOAD_LENGTH_REQUIRED", message: "Taille de l'envoi requise." });
    return true;
  }
  if (len > UPLOAD_MAX_BODY) {
    res.status(413).json({
      success: false,
      code: "UPLOAD_TOO_LARGE",
      message: `Envoi trop volumineux (${Math.round(UPLOAD_MAX_BODY / (1024 * 1024))} Mo maximum au total).`,
    });
    return true;
  }
  const userKey = String(req.user?.userId ?? req.ip);
  if ((inFlightByUser.get(userKey) || 0) >= UPLOAD_MAX_PER_USER) {
    res.set("Retry-After", "10");
    res.status(429).json({ success: false, code: "UPLOAD_USER_BUSY", message: "Un envoi est déjà en cours, patientez." });
    return true;
  }
  if (uploadsInFlight >= UPLOAD_MAX_CONCURRENT) {
    res.set("Retry-After", "10");
    res.status(503).json({ success: false, code: "UPLOAD_BUSY", message: "Serveur occupé, réessayez dans quelques secondes." });
    return true;
  }
  return false;
}

/** Vérifie le type réel de tous les fichiers puis les écrit sur disque (tout ou rien). */
async function validateAndPersist(req) {
  const files = Array.isArray(req.files) ? req.files : req.file ? [req.file] : [];
  if (!files.length) return;

  // 1. Validation complète AVANT toute écriture.
  const plan = files.map((file) => {
    const expected = checkFileName(file.originalname);
    const detected = detectFileType(file.buffer);
    if (!detected) {
      throw uploadError("Fichier refusé : contenu non reconnu (PDF, JPEG, PNG ou DOCX attendu).", 415, "UPLOAD_CONTENT_UNKNOWN");
    }
    if (detected !== expected) {
      throw uploadError("Fichier refusé : le contenu ne correspond pas à l'extension.", 415, "UPLOAD_CONTENT_MISMATCH");
    }
    return { file, type: detected };
  });

  // 2. Écriture sous un nom aléatoire, extension tirée du type RÉEL.
  const dir = uploadDir();
  await fs.promises.mkdir(dir, { recursive: true });
  req._uploadedPaths = req._uploadedPaths || [];
  for (const { file, type } of plan) {
    const def = ALLOWED_UPLOAD_TYPES[type];
    const filename = `${crypto.randomUUID()}.${def.extensions[0]}`;
    const fullPath = path.join(dir, filename);
    try {
      await fs.promises.writeFile(fullPath, file.buffer, { flag: "wx", mode: 0o640 });
    } catch (e) {
      // écriture partielle (disque plein…) : on retire le morceau écrit ; EEXIST = fichier d'un autre, on n'y touche pas
      if (e.code !== "EEXIST") await fs.promises.unlink(fullPath).catch(() => {});
      throw e;
    }
    req._uploadedPaths.push(fullPath);

    file.filename = filename;
    file.path = fullPath;
    file.destination = dir;
    file.mimetype = def.mime; // type réel, pas celui annoncé par le client
    file.detectedType = type;
    file.originalname = cleanOriginalName(file.originalname);
    file.size = file.buffer.length;
    delete file.buffer; // libère la mémoire
  }
}

function withValidation(multerMiddleware) {
  return (req, res, next) => {
    if (rejectBeforeReading(req, res)) return;

    const userKey = String(req.user?.userId ?? req.ip);
    uploadsInFlight += 1;
    inFlightByUser.set(userKey, (inFlightByUser.get(userKey) || 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      uploadsInFlight -= 1;
      const n = (inFlightByUser.get(userKey) || 1) - 1;
      if (n > 0) inFlightByUser.set(userKey, n);
      else inFlightByUser.delete(userKey);
    };
    res.on("finish", release);
    res.on("close", release);
    // Lecture du corps trop lente (goutte-à-goutte) : connexion fermée, la place est libérée par 'close'.
    // Le minuteur ne couvre que la lecture : le contrôleur n'est jamais interrompu.
    const readTimer = setTimeout(() => req.destroy(), UPLOAD_TIMEOUT_MS);
    if (typeof readTimer.unref === "function") readTimer.unref();
    res.on("close", () => clearTimeout(readTimer));

    registerCleanup(req, res);
    multerMiddleware(req, res, (err) => {
      clearTimeout(readTimer);
      if (err) return next(err);
      validateAndPersist(req)
        .then(() => next())
        .catch(async (e) => {
          // Échec à mi-écriture : on retire ce qui a déjà été écrit.
          await purgeUploaded(req);
          if (!String(e?.code || "").startsWith("UPLOAD_")) {
            // Erreur technique (droits, disque…) : détail dans les journaux, jamais le chemin serveur au client.
            console.error("[upload] échec d'enregistrement :", e?.code || e?.message);
            return next(uploadError("Erreur lors de l'enregistrement du fichier.", 500, "UPLOAD_STORAGE_FAILED"));
          }
          next(e);
        });
    });
  };
}

module.exports = {
  array: (field, maxCount) => withValidation(memoryUpload.array(field, Math.min(maxCount || UPLOAD_LIMITS.files, UPLOAD_LIMITS.files))),
  single: (field) => withValidation(memoryUpload.single(field)),
  // utilitaires exportés pour les tests et le script d'audit
  _internals: { checkFileName, cleanOriginalName },
};
