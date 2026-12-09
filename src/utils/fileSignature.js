// Détection du type RÉEL d'un fichier par ses premiers octets (signatures « magiques »).
// Limitée aux types de la liste blanche (config/uploads.js) : tout le reste renvoie null.
// Équivalent ciblé du paquet file-type (dont les versions récentes sont ESM-only), sans dépendance.

const PDF = Buffer.from("%PDF-", "ascii");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function startsWith(buf, sig, offset = 0) {
  return buf.length >= offset + sig.length && buf.subarray(offset, offset + sig.length).equals(sig);
}

/**
 * Un DOCX est une archive ZIP qui contient [Content_Types].xml et word/document.xml.
 * On lit les noms d'entrée du répertoire central (fin du fichier), sans décompresser.
 */
function isDocx(buf) {
  if (!startsWith(buf, ZIP)) return false;
  const tail = buf.subarray(Math.max(0, buf.length - 256 * 1024)).toString("latin1");
  const head = buf.subarray(0, Math.min(buf.length, 256 * 1024)).toString("latin1");
  const has = (name) => tail.includes(name) || head.includes(name);
  // Un .docm (macros) contient vbaProject.bin : refusé.
  return has("[Content_Types].xml") && has("word/document.xml") && !has("vbaProject.bin");
}

/** Renvoie "pdf" | "png" | "jpg" | "docx" | null. */
function detectFileType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  // En-tête exigé au tout début (plus strict que la norme, qui tolère 1 Ko de préfixe : évite les fichiers « polyglottes »).
  if (startsWith(buf, PDF)) return "pdf";
  if (startsWith(buf, PNG)) return "png";
  if (startsWith(buf, JPEG)) return "jpg";
  if (isDocx(buf)) return "docx";
  return null;
}

module.exports = { detectFileType };
