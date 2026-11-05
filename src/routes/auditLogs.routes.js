const router = require("express").Router();
const requireAuth = require("../middlewares/auth.middleware");
const requirePermission = require("../middlewares/requirePermission.middleware");
const P = require("../constants/permissions");
const c = require("../controllers/auditLogs.controllers");

// Journal d'audit (contient old_value / new_value) : administration uniquement.
router.use(requireAuth, requirePermission(P.PERMISSIONS_MANAGE));

router.get("/", c.list);
router.get("/:id", c.getById);

module.exports = router;
