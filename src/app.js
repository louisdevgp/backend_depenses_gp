const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const multer = require("multer");
const { corsOrigin } = require("./config/cors");

const app = express();

// Derrière un reverse proxy (nginx...), TRUST_PROXY=1 pour que req.ip soit l'IP client (rate limiting).
if (process.env.TRUST_PROXY) {
  const v = String(process.env.TRUST_PROXY).trim();
  app.set("trust proxy", /^\d+$/.test(v) ? Number(v) : v === "true" ? true : v);
}

app.use(helmet());
app.use(cors({ origin: corsOrigin }));
app.use(
  express.json({
    limit: "20mb",
    verify: (req, _res, buf) => {
      if (buf && buf.length) {
        req.rawBody = buf;
      }
    },
  })
);
app.use(morgan("dev"));
app.set("json replacer", (key, value) => {
  return typeof value === "bigint" ? value.toString() : value;
});

app.use("/api", require("./routes"));
// Plus de service statique de /uploads : les fichiers passent par GET /api/documents/:id/download (contrôle d'accès).

app.get("/health", (req, res) => res.json({ ok: true }));

// Error handler (JSON only, including multer errors)
app.use((err, _req, res, _next) => {
  if (!err) return res.status(500).json({ success: false, message: "Erreur serveur" });

  if (err instanceof multer.MulterError) {
    const msg =
      err.code === "LIMIT_FILE_SIZE"
        ? "Fichier trop volumineux (20MB max)"
        : err.message || "Erreur upload fichier";
    return res.status(400).json({ success: false, message: msg });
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
});

module.exports = app;



