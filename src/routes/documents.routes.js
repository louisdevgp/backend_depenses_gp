const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const requirePermission = require("../middlewares/requirePermission.middleware");
const P = require("../constants/permissions");
const upload = require("../middlewares/upload.middleware");
const { uploadLimiter } = require("../middlewares/rateLimit.middleware");
const c = require("../controllers/documents.controllers");

// Charge le profil de permissions (req.user.permissions / roles) utilisé par les contrôles
// de visibilité demande/réception. Le contrôle fin (droit sur LA demande) est fait dans le contrôleur.
const READ_DOCUMENT_PERMISSIONS = [
  P.DEMANDE_LIST,
  P.DEMANDE_LIST_ALL,
  P.DEMANDE_LIST_SELF,
  P.DEMANDE_LIST_ASSIGNED_ACHETEUR,
  P.DEMANDE_CREATE_FOR_AGENT,
  P.VALIDATION_LIST_PENDING,
  P.VALIDATION_LIST_DONE,
  P.PAIEMENT_GET,
  P.PAIEMENT_LIST,
  P.RECEPTION_LIST,
  P.RECEPTION_LIST_SELF,
  P.RECEPTION_LIST_ALL,
].filter(Boolean);

// Ordre : authentification → droits → limite de débit → upload (validé, sans fichier orphelin) → contrôleur.
router.post("/upload", auth, requirePermission(READ_DOCUMENT_PERMISSIONS), uploadLimiter, upload.array("files", 10), c.uploadMany);
router.get("/", auth, requirePermission(READ_DOCUMENT_PERMISSIONS), c.list);
router.get("/:id/download", auth, requirePermission(READ_DOCUMENT_PERMISSIONS), c.download);
router.get("/:id", auth, requirePermission(READ_DOCUMENT_PERMISSIONS), c.getById);
router.delete("/:id", auth, requirePermission(READ_DOCUMENT_PERMISSIONS), c.remove);

module.exports = router;
