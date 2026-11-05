const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const ctrl = require("../controllers/validation.controllers");
const requirePermission = require("../middlewares/requirePermission.middleware");
const requireWeeklyOtp = require("../middlewares/requireWeeklyOtp.middleware");
const P = require("../constants/permissions");
const requireSignatureFlow = require("../middlewares/requireSignatureFlow.middleware");

router.get("/pending", auth, requirePermission(P.VALIDATION_LIST_PENDING), ctrl.listMyPendingValidations);
router.post("/:stepId/approve", auth, requireSignatureFlow, requirePermission(P.VALIDATION_APPROVE), ctrl.approveStep);
router.post("/:stepId/signature/start", auth, requirePermission(P.VALIDATION_APPROVE), requireWeeklyOtp, ctrl.startSignature);
router.post("/:stepId/signature/complete", auth, requirePermission(P.VALIDATION_APPROVE), ctrl.completeSignature);
router.get("/:stepId/signature/download", auth, requirePermission(P.VALIDATION_APPROVE), ctrl.downloadSignature);
router.post("/:stepId/reject", auth, requirePermission(P.VALIDATION_REJECT), ctrl.rejectStep);
router.post("/:stepId/cancel", auth, requirePermission(P.VALIDATION_CANCEL), ctrl.cancelStep);
router.post(
	"/:stepId/return-for-modification",
	auth,
	requirePermission(P.VALIDATION_RETURN_FOR_MODIFICATION),
	ctrl.returnForModification
);

router.get(
	"/demande/:demandeId",
	auth,
	requirePermission([
		P.DEMANDE_LIST,
		P.DEMANDE_LIST_SELF,
		P.DEMANDE_LIST_ASSIGNED_ACHETEUR,
		P.VALIDATION_LIST_PENDING,
		P.VALIDATION_LIST_DONE,
		P.DEMANDE_CREATE_FOR_AGENT,
		P.PAIEMENT_GET,
	]),
	ctrl.listByDemande
);
router.get("/done", auth, requirePermission(P.VALIDATION_LIST_DONE), ctrl.validationDone);
router.get("/history", auth, requirePermission(P.VALIDATION_LIST_DONE), ctrl.validationHistory);
router.get("/uuid/:uuid", auth, requirePermission(P.VALIDATION_GET), ctrl.getByUuid);
router.get("/done-by-demande/:demandeUuid", auth, requirePermission(P.VALIDATION_LIST_DONE), ctrl.getValidationsDoneBydemande);

module.exports = router;
