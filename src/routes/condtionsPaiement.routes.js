const router = require("express").Router();
const requireAuth = require("../middlewares/auth.middleware");
const requirePermission = require("../middlewares/requirePermission.middleware");
const P = require("../constants/permissions");
const c = require("../controllers/conditionsPaiement.controllers");

// API brute sur les conditions de paiement (sans contrôle de périmètre) : administration uniquement.
// Les conditions sont gérées dans le flux métier via /demandes, /validations et /paiements.
router.use(requireAuth, requirePermission(P.PERMISSIONS_MANAGE));

router.post("/", c.create);
router.get("/", c.list);
router.get("/:id", c.getById);
router.get("/by-demande/:demandeId", c.listByDemande);
router.patch("/:id", c.update);
router.delete("/:id", c.remove);

module.exports = router;
