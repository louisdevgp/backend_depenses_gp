// Configuration UNIQUE des fichiers acceptés (incident du 2026-12-09 : dépôt d'un .php dans uploads/).
// Tout fichier doit correspondre à une entrée de cette liste sur TROIS points :
//   1. l'extension du nom d'origine, 2. le mimetype annoncé, 3. le type réel lu dans les premiers octets.
const path = require("path");

const ALLOWED_UPLOAD_TYPES = {
  pdf: { mime: "application/pdf", extensions: ["pdf"], inline: true },
  jpg: { mime: "image/jpeg", extensions: ["jpg", "jpeg"], inline: true, altMimes: ["image/jpg", "image/pjpeg"] },
  png: { mime: "image/png", extensions: ["png"], inline: true },
  // Proposé par le formulaire de création de demande. Toujours servi en téléchargement (jamais affiché).
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    extensions: ["docx"],
    inline: false,
    // Postes sans Office : le navigateur annonce souvent octet-stream. Le type réel (signature) reste exigé.
    altMimes: ["application/octet-stream"],
  },
};

// Refusées quelle que soit la liste blanche (aussi en position intermédiaire : facture.php.pdf).
const FORBIDDEN_EXTENSIONS = new Set([
  "php", "php3", "php4", "php5", "php7", "php8", "phps", "pht", "phtml", "phar",
  "html", "htm", "xhtml", "shtml", "svg", "svgz", "xml",
  "js", "mjs", "cjs", "jsp", "jspx", "asp", "aspx", "cgi", "pl", "py", "rb",
  "sh", "bash", "bat", "cmd", "ps1", "vbs", "exe", "dll", "msi", "com", "scr", "jar", "htaccess",
]);

const MB = 1024 * 1024;
const envInt = (name, fallback) => {
  const n = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Les fichiers sont lus en mémoire avant validation : les valeurs venant de l'environnement sont plafonnées.
const UPLOAD_LIMITS = {
  // 20 Mo : valeur déjà contrôlée par le front (utils/uploadLimits.js).
  fileSize: Math.min(envInt("UPLOAD_MAX_FILE_MB", 20), 25) * MB,
  files: Math.min(envInt("UPLOAD_MAX_FILES", 10), 10),
  fields: 50,
  fieldSize: 100 * 1024,
  parts: 70,
};

// Nombre d'envois traités en même temps (protection mémoire) ; au-delà : 503 + Retry-After.
const UPLOAD_MAX_CONCURRENT = Math.min(envInt("UPLOAD_MAX_CONCURRENT", 4), 10);
// Taille maximale du corps multipart : tous les fichiers + 1 Mo pour les champs et en-têtes.
const UPLOAD_MAX_BODY = UPLOAD_LIMITS.fileSize * UPLOAD_LIMITS.files + MB;

function uploadDir() {
  return process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.join(process.cwd(), "uploads");
}

/** Type (clé de ALLOWED_UPLOAD_TYPES) correspondant à une extension, sinon null. */
function typeForExtension(ext) {
  const e = String(ext || "").toLowerCase().replace(/^\./, "");
  return Object.keys(ALLOWED_UPLOAD_TYPES).find((k) => ALLOWED_UPLOAD_TYPES[k].extensions.includes(e)) || null;
}

/** Le mimetype annoncé correspond-il au type ? */
function mimeMatchesType(mime, type) {
  const def = ALLOWED_UPLOAD_TYPES[type];
  if (!def) return false;
  const m = String(mime || "").toLowerCase().trim();
  return m === def.mime || (def.altMimes || []).includes(m);
}

module.exports = {
  ALLOWED_UPLOAD_TYPES,
  FORBIDDEN_EXTENSIONS,
  UPLOAD_LIMITS,
  UPLOAD_MAX_CONCURRENT,
  UPLOAD_MAX_BODY,
  uploadDir,
  typeForExtension,
  mimeMatchesType,
};
