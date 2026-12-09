// Gestionnaire d'erreurs JSON de l'API (erreurs multer, refus d'upload, Prisma, erreurs métier).
// Module séparé pour être utilisé à l'identique par app.js et par les tests.
const multer = require("multer");

// eslint-disable-next-line no-unused-vars
module.exports = function errorHandler(err, _req, res, _next) {
  if (!err) return res.status(500).json({ success: false, message: "Erreur serveur" });

  if (err instanceof multer.MulterError) {
    const { UPLOAD_LIMITS } = require("../config/uploads");
    const MESSAGES = {
      LIMIT_FILE_SIZE: [413, `Fichier trop volumineux (${Math.round(UPLOAD_LIMITS.fileSize / 1048576)} Mo maximum).`],
      LIMIT_FILE_COUNT: [400, `Trop de fichiers (${UPLOAD_LIMITS.files} maximum par envoi).`],
      LIMIT_UNEXPECTED_FILE: [400, "Champ de fichier inattendu."],
      LIMIT_PART_COUNT: [400, "Formulaire trop volumineux."],
      LIMIT_FIELD_COUNT: [400, "Formulaire trop volumineux."],
      LIMIT_FIELD_VALUE: [400, "Valeur de champ trop longue."],
    };
    const [status, msg] = MESSAGES[err.code] || [400, "Fichier refusé."];
    return res.status(status).json({ success: false, code: err.code, message: msg });
  }

  // Fichier refusé par la validation d'upload (extension, type annoncé, type réel).
  if (String(err.code || "").startsWith("UPLOAD_")) {
    return res.status(Number(err.statusCode) || 400).json({ success: false, code: err.code, message: err.message });
  }

  // Erreurs Prisma / internes : ne jamais renvoyer le détail technique au client.
  const isPrismaError = String(err.name || "").startsWith("PrismaClient") || /^P\d{4}$/.test(String(err.code || ""));
  if (isPrismaError) {
    console.error("[error]", err);
    return res.status(500).json({ success: false, message: "Erreur serveur" });
  }

  const status = Number(err.statusCode || err.status);
  if (err.message) {
    return res
      .status(status >= 400 && status < 600 ? status : 400)
      .json({ success: false, message: err.message });
  }

  return res.status(500).json({ success: false, message: "Erreur serveur" });
};
