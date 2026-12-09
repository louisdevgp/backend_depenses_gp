const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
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

// Gestionnaire d'erreurs JSON (multer, refus d'upload, Prisma, erreurs métier)
app.use(require("./middlewares/errorHandler"));

module.exports = app;



