// Envoi d'un fichier stocké dans uploads/ avec des en-têtes défensifs.
// - Content-Type fixé par le serveur d'après l'extension stockée (elle-même tirée du type réel à l'upload) ;
// - affichage « inline » seulement pour PDF / JPEG / PNG, tout le reste en téléchargement ;
// - nosniff + CSP « default-src 'none'; sandbox » : même un fichier piégé ne peut pas exécuter de script.
const path = require("path");
const { ALLOWED_UPLOAD_TYPES, typeForExtension } = require("../config/uploads");

function contentDisposition(kind, displayName) {
  // Noms anciens en base : on retire aussi contrôles, invisibles et caractères de sens d'écriture.
  // Array.from : coupe par caractère (un emoji n'est jamais tronqué en moitié invalide).
  const name =
    Array.from(
      String(displayName || "fichier")
        .normalize("NFC")
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "_")
        .replace(/["\\]/g, "")
    )
      .slice(0, 200)
      .join("") || "fichier";
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, "_");
  // RFC 5987 : « ' ( ) * » ne sont pas encodés par encodeURIComponent mais interdits dans filename*.
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${kind}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** Calcule les en-têtes de sécurité pour un fichier stocké (exporté pour les tests). */
function storedFileHeaders(filePath, displayName) {
  const type = typeForExtension(path.extname(filePath));
  const def = type ? ALLOWED_UPLOAD_TYPES[type] : null;
  const inline = Boolean(def && def.inline);
  return {
    "Content-Type": def ? def.mime : "application/octet-stream",
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", displayName),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
  };
}

function sendStoredFile(res, filePath, displayName) {
  const headers = storedFileHeaders(filePath, displayName);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  return res.sendFile(filePath, { dotfiles: "deny", headers }, (err) => {
    if (!err) return;
    // Le message d'erreur de send() contient le chemin disque : jamais renvoyé au client.
    console.error("[download] envoi impossible :", err.code || err.message);
    if (res.headersSent) return res.destroy?.();
    res.removeHeader("Content-Disposition");
    res.removeHeader("Content-Security-Policy");
    res.removeHeader("Cache-Control");
    res.status(err.statusCode === 404 || err.code === "ENOENT" ? 404 : 500).set("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ success: false, message: "Fichier introuvable sur le serveur" }));
  });
}

module.exports = { sendStoredFile, storedFileHeaders };
