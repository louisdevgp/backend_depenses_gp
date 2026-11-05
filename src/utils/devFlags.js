// Exposition de secrets (code OTP, token de reset) dans les réponses API pour faciliter le dev
// quand aucun SMTP n'est configuré. Double garde : opt-in explicite ET hors production.
function isDevTokenExposureEnabled() {
  const optIn = ["1", "true", "yes", "on"].includes(
    String(process.env.AUTH_DEV_EXPOSE_TOKENS || "").trim().toLowerCase()
  );
  const isProd = String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
  return optIn && !isProd;
}

module.exports = { isDevTokenExposureEnabled };
