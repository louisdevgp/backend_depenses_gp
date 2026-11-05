// Les actions engageantes (création de demande, validation, paiement, réception, visas) doivent passer
// par le parcours signé : /signature/start (OTP hebdomadaire) -> Firma -> /signature/complete.
// Les routes "directes" équivalentes ne restent utilisables que si on l'autorise explicitement
// (environnement sans Firma) via ALLOW_ACTIONS_WITHOUT_SIGNATURE=1.

function isDirectActionAllowed() {
  return ["1", "true", "yes", "on"].includes(
    String(process.env.ALLOW_ACTIONS_WITHOUT_SIGNATURE || "").trim().toLowerCase()
  );
}

module.exports = function requireSignatureFlow(_req, res, next) {
  if (isDirectActionAllowed()) return next();
  return res.status(403).json({
    success: false,
    code: "SIGNATURE_REQUIRED",
    message: "Cette action doit être signée électroniquement (parcours de signature).",
  });
};
module.exports.isDirectActionAllowed = isDirectActionAllowed;
