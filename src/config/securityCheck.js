// Vérifications de configuration au démarrage.
// N'empêche pas le démarrage (pour ne pas couper la prod sur un oubli), mais signale bruyamment
// chaque réglage dangereux dans les logs.

const MIN_SECRET_LENGTH = 32;

function envFlag(name) {
  return ["1", "true", "yes", "on"].includes(String(process.env[name] || "").trim().toLowerCase());
}

function runSecurityChecks(logger = console) {
  const warnings = [];
  const isProd = String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";

  if (!isProd) {
    warnings.push("NODE_ENV n'est pas 'production' (à définir sur le serveur de prod).");
  }

  for (const name of ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"]) {
    const value = String(process.env[name] || "");
    if (!value) warnings.push(`${name} absent.`);
    else if (value.length < MIN_SECRET_LENGTH) warnings.push(`${name} trop court (< ${MIN_SECRET_LENGTH} caractères).`);
  }
  if (process.env.JWT_ACCESS_SECRET && process.env.JWT_ACCESS_SECRET === process.env.JWT_REFRESH_SECRET) {
    warnings.push("JWT_ACCESS_SECRET et JWT_REFRESH_SECRET sont identiques.");
  }
  if (!process.env.SIGNATURE_SECRET) {
    warnings.push(
      "SIGNATURE_SECRET absent : les QR codes sont signés avec JWT_ACCESS_SECRET. " +
        "Avant toute rotation des secrets JWT, copier la valeur ACTUELLE de JWT_ACCESS_SECRET dans SIGNATURE_SECRET " +
        "pour que les QR déjà imprimés restent vérifiables."
    );
  }

  if (envFlag("FIRMA_WEBHOOK_SKIP_VERIFY")) {
    warnings.push("FIRMA_WEBHOOK_SKIP_VERIFY actif : n'importe qui peut forger un webhook de signature.");
  }
  if (envFlag("AUTH_DEV_EXPOSE_TOKENS") && isProd) {
    warnings.push("AUTH_DEV_EXPOSE_TOKENS est ignoré en production mais devrait être retiré du .env.");
  }
  if (!process.env.CORS_ORIGINS && !process.env.FRONTEND_URL) {
    warnings.push("Ni CORS_ORIGINS ni FRONTEND_URL : CORS ouvert à toutes les origines.");
  }

  if (warnings.length) {
    const level = isProd ? "error" : "warn";
    logger[level](`[securite] ${warnings.length} point(s) de configuration à corriger :`);
    for (const w of warnings) logger[level](`  - ${w}`);
  }
  return warnings;
}

module.exports = { runSecurityChecks };
