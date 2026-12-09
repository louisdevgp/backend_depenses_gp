// Tests de l'upload sécurisé (incident 2026-12-09). Lancement : npm test
// Un mini-serveur Express reproduit la chaîne réelle : authentification → upload → contrôleur → gestionnaire d'erreurs.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Dossier d'upload temporaire et petite taille max, AVANT de charger les modules.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "gp-upload-test-"));
process.env.UPLOAD_DIR = TMP;
process.env.UPLOAD_MAX_FILE_MB = "1";

const express = require("express");
const upload = require("./upload.middleware");
const errorHandler = require("./errorHandler");
const { sendStoredFile } = require("../utils/sendStoredFile");
const { detectFileType } = require("../utils/fileSignature");
const { resolveUploadsPathFromUrl } = require("../services/signatures.services");

// --- Contenus de test ---------------------------------------------------------------
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200, 0)]);
const PHP = Buffer.from("<?php echo 1;?>");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from("<html><script>alert(1)</script></html>");

// --- Serveur de test ------------------------------------------------------------------
let server;
let base;

test.before(async () => {
  const app = express();
  const fakeAuth = (req, res, next) =>
    req.headers.authorization === "Bearer test" ? ((req.user = { userId: 1 }), next()) : res.status(401).json({ message: "Unauthorized" });

  app.post("/upload", fakeAuth, upload.array("files", 10), (req, res) =>
    res.status(201).json({ files: req.files.map((f) => ({ filename: f.filename, mimetype: f.mimetype, originalname: f.originalname })) })
  );
  // Contrôleur qui refuse APRÈS l'upload (ex. droits insuffisants sur la demande) : les fichiers doivent disparaître.
  app.post("/upload-puis-refus", fakeAuth, upload.array("files", 10), (_req, res) => res.status(403).json({ message: "refusé" }));
  // Contrôleur qui plante (ex. erreur base de données).
  app.post("/upload-puis-erreur", fakeAuth, upload.array("files", 10), () => {
    throw new Error("panne base de données");
  });
  // Contrôleur lent qui refuse : le client aura coupé la connexion avant la réponse.
  app.post("/upload-lent-puis-refus", fakeAuth, upload.array("files", 10), (_req, res) =>
    setTimeout(() => res.status(403).json({ message: "refusé" }), 300)
  );
  app.get("/fichier/:name", (req, res) => sendStoredFile(res, path.join(TMP, path.basename(req.params.name)), req.query.nom || "fichier"));
  app.use(errorHandler);

  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function filesOnDisk() {
  return fs.readdirSync(TMP).filter((n) => fs.statSync(path.join(TMP, n)).isFile());
}

function clearDisk() {
  for (const n of filesOnDisk()) fs.unlinkSync(path.join(TMP, n));
}

async function send(url, files, { auth = true } = {}) {
  const form = new FormData();
  form.append("type_document", "devis");
  for (const f of files) form.append("files", new Blob([f.content], { type: f.type }), f.name);
  const res = await fetch(base + url, { method: "POST", body: form, headers: auth ? { Authorization: "Bearer test" } : {} });
  const body = await res.json().catch(() => ({}));
  // le nettoyage se fait à la fin de la réponse : on laisse la boucle d'événements le terminer
  await new Promise((r) => setTimeout(r, 50));
  return { status: res.status, body };
}

// --- Acceptés -------------------------------------------------------------------------
test("un PDF valide est accepté, renommé (UUID) avec l'extension du type réel", async () => {
  clearDisk();
  const { status, body } = await send("/upload", [{ name: "Facture été 2026.PDF", type: "application/pdf", content: PDF }]);
  assert.equal(status, 201);
  const [f] = body.files;
  assert.match(f.filename, /^[0-9a-f-]{36}\.pdf$/);
  assert.equal(f.mimetype, "application/pdf");
  assert.equal(f.originalname, "Facture été 2026.PDF"); // conservé (nettoyé) pour l'affichage seulement
  assert.deepEqual(filesOnDisk(), [f.filename]);
});

test("une image PNG et une image JPEG valides sont acceptées", async () => {
  clearDisk();
  const { status, body } = await send("/upload", [
    { name: "photo.png", type: "image/png", content: PNG },
    { name: "scan.jpeg", type: "image/jpeg", content: JPG },
  ]);
  assert.equal(status, 201);
  assert.equal(body.files.length, 2);
  assert.match(body.files[1].filename, /\.jpg$/);
  assert.equal(filesOnDisk().length, 2);
});

// --- Refusés : aucun fichier ne doit rester -------------------------------------------
const REFUS = [
  ["un .php (même annoncé comme PDF)", [{ name: "shell.php", type: "application/pdf", content: PHP }], 415],
  ["un .svg", [{ name: "logo.svg", type: "image/svg+xml", content: SVG }], 415],
  ["un .html", [{ name: "page.html", type: "text/html", content: HTML }], 415],
  ["une double extension facture.pdf.php", [{ name: "facture.pdf.php", type: "application/pdf", content: PDF }], 415],
  ["une double extension facture.php.pdf", [{ name: "facture.php.pdf", type: "application/pdf", content: PDF }], 415],
  ["un .exe renommé en .pdf (faux type réel)", [{ name: "virus.pdf", type: "application/pdf", content: EXE }], 415],
  ["un HTML renommé en .png", [{ name: "image.png", type: "image/png", content: HTML }], 415],
  ["un fichier sans extension", [{ name: "document", type: "application/pdf", content: PDF }], 415],
  ["un mimetype qui ne correspond pas à l'extension", [{ name: "rapport.pdf", type: "text/html", content: PDF }], 415],
  ["un fichier trop gros (limite de test : 1 Mo)", [{ name: "gros.pdf", type: "application/pdf", content: Buffer.concat([PDF, Buffer.alloc(1.5 * 1024 * 1024)]) }], 413],
  ["un lot dont un seul fichier est invalide (tout ou rien)", [
    { name: "ok.pdf", type: "application/pdf", content: PDF },
    { name: "ko.pdf", type: "application/pdf", content: EXE },
  ], 415],
];

for (const [label, files, expected] of REFUS) {
  test(`refuse ${label}, sans laisser de fichier`, async () => {
    clearDisk();
    const { status, body } = await send("/upload", files);
    assert.equal(status, expected);
    assert.equal(body.success, false);
    assert.ok(body.message && typeof body.message === "string");
    assert.deepEqual(filesOnDisk(), []);
  });
}

test("refuse un upload sans être connecté (401), sans laisser de fichier", async () => {
  clearDisk();
  const { status } = await send("/upload", [{ name: "facture.pdf", type: "application/pdf", content: PDF }], { auth: false });
  assert.equal(status, 401);
  assert.deepEqual(filesOnDisk(), []);
});

test("supprime les fichiers si le contrôleur refuse ensuite la requête (403)", async () => {
  clearDisk();
  const { status } = await send("/upload-puis-refus", [{ name: "facture.pdf", type: "application/pdf", content: PDF }]);
  assert.equal(status, 403);
  assert.deepEqual(filesOnDisk(), []);
});

test("supprime les fichiers si le contrôleur échoue (erreur serveur)", async () => {
  clearDisk();
  const { status } = await send("/upload-puis-erreur", [{ name: "facture.pdf", type: "application/pdf", content: PDF }]);
  assert.ok(status >= 400);
  assert.deepEqual(filesOnDisk(), []);
});

/** Envoi multipart brut (http) : permet de couper la connexion ou d'annoncer une fausse taille. */
function rawMultipart({ name, type, content }) {
  const boundary = "----gptest" + Date.now();
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`
  );
  return { boundary, body: Buffer.concat([head, content, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}

test("supprime les fichiers si le client coupe la connexion avant un refus", async () => {
  clearDisk();
  const http = require("http");
  const { boundary, body } = rawMultipart({ name: "facture.pdf", type: "application/pdf", content: PDF });
  await new Promise((resolve) => {
    const req = http.request(`${base}/upload-lent-puis-refus`, {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
    });
    req.on("error", () => resolve());
    req.end(body, () => setTimeout(() => (req.destroy(), resolve()), 100)); // coupe pendant que le contrôleur « réfléchit »
  });
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(filesOnDisk(), []);
});

test("refuse d'emblée un envoi dont la taille annoncée dépasse le maximum (413)", async () => {
  clearDisk();
  const http = require("http");
  const { boundary, body } = rawMultipart({ name: "facture.pdf", type: "application/pdf", content: PDF });
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/upload`, {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": 500 * 1024 * 1024 },
    });
    req.on("response", (res) => (res.resume(), resolve(res.statusCode)));
    req.on("error", reject);
    req.write(body); // on n'envoie pas les 500 Mo annoncés : la réponse doit arriver avant
  });
  assert.equal(status, 413);
  assert.deepEqual(filesOnDisk(), []);
});

test("un même utilisateur ne peut pas avoir plus de 2 envois en cours (429)", async () => {
  clearDisk();
  const http = require("http");
  const { boundary, body } = rawMultipart({ name: "facture.pdf", type: "application/pdf", content: PDF });
  const headers = { Authorization: "Bearer test", "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length };
  // deux envois « lents » : on n'envoie que le début du corps
  const pending = [1, 2].map(() => {
    const r = http.request(`${base}/upload`, { method: "POST", headers });
    r.on("error", () => {});
    r.write(body.subarray(0, 20));
    return r;
  });
  await new Promise((r) => setTimeout(r, 100));
  const { status, body: json } = await send("/upload", [{ name: "facture.pdf", type: "application/pdf", content: PDF }]);
  pending.forEach((r) => r.destroy());
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(status, 429);
  assert.equal(json.code, "UPLOAD_USER_BUSY");
  // les places sont libérées après la coupure
  const after = await send("/upload", [{ name: "facture.pdf", type: "application/pdf", content: PDF }]);
  assert.equal(after.status, 201);
});

test("une erreur d'écriture disque renvoie un message générique, sans chemin serveur", async () => {
  clearDisk();
  const blocker = path.join(TMP, "pas-un-dossier");
  fs.writeFileSync(blocker, "x");
  process.env.UPLOAD_DIR = path.join(blocker, "sous-dossier"); // mkdir impossible
  try {
    const { status, body } = await send("/upload", [{ name: "facture.pdf", type: "application/pdf", content: PDF }]);
    assert.equal(status, 500);
    assert.equal(body.code, "UPLOAD_STORAGE_FAILED");
    assert.ok(!body.message.includes(TMP) && !/[\\/]/.test(body.message));
  } finally {
    process.env.UPLOAD_DIR = TMP;
    fs.unlinkSync(blocker);
  }
});

test("le nom d'origine perd les caractères invisibles et de sens d'écriture", () => {
  const { cleanOriginalName } = upload._internals;
  assert.equal(cleanOriginalName("rapport\u202Egnp.pdf"), "rapport_gnp.pdf");
  assert.equal(cleanOriginalName("..\\..\\a\u200B.pdf"), "a_.pdf");
  assert.equal(cleanOriginalName("Facture été.pdf"), "Facture été.pdf");
});

// --- Service des fichiers -------------------------------------------------------------
test("un PDF servi porte les en-têtes de sécurité et s'affiche en ligne", async () => {
  clearDisk();
  fs.writeFileSync(path.join(TMP, "11111111-1111-4111-8111-111111111111.pdf"), PDF);
  const res = await fetch(`${base}/fichier/11111111-1111-4111-8111-111111111111.pdf?nom=${encodeURIComponent("Facture été.pdf")}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.match(res.headers.get("content-disposition"), /^inline; filename="Facture _t_\.pdf"; filename\*=UTF-8''Facture%20%C3%A9t%C3%A9\.pdf$/);
});

test("un nom long finissant par un emoji reste téléchargeable", async () => {
  clearDisk();
  fs.writeFileSync(path.join(TMP, "22222222-2222-4222-8222-222222222222.pdf"), PDF);
  const nom = "a".repeat(199) + "\u{1F600}.pdf";
  const res = await fetch(`${base}/fichier/22222222-2222-4222-8222-222222222222.pdf?nom=${encodeURIComponent(nom)}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition"), /%F0%9F%98%80$/);
  assert.equal(Array.from(upload._internals.cleanOriginalName("b".repeat(254) + "\u{1F600}x")).length, 255);
});

test("un ancien fichier hors liste blanche (.php, .html) part en téléchargement brut", async () => {
  clearDisk();
  fs.writeFileSync(path.join(TMP, "ancien.html"), HTML);
  const res = await fetch(`${base}/fichier/ancien.html`);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.match(res.headers.get("content-disposition"), /^attachment;/);
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
});

test("un fichier absent renvoie 404 sans révéler le chemin disque", async () => {
  const res = await fetch(`${base}/fichier/inexistant.pdf`);
  const text = await res.text();
  assert.equal(res.status, 404);
  assert.ok(!text.includes(TMP) && !text.includes("ENOENT"));
});

// --- Unitaires ------------------------------------------------------------------------
test("detectFileType reconnaît les signatures et rien d'autre", () => {
  assert.equal(detectFileType(PDF), "pdf");
  assert.equal(detectFileType(PNG), "png");
  assert.equal(detectFileType(JPG), "jpg");
  assert.equal(detectFileType(EXE), null);
  assert.equal(detectFileType(PHP), null);
  assert.equal(detectFileType(Buffer.from("<html>%PDF-1.4")), null);
});

test("resolveUploadsPathFromUrl ne sort jamais du dossier uploads", () => {
  assert.equal(resolveUploadsPathFromUrl("/uploads/../.env"), null);
  assert.equal(resolveUploadsPathFromUrl("/uploads/%2e%2e/%2e%2e/etc/passwd"), null);
  assert.equal(resolveUploadsPathFromUrl("/etc/passwd"), null);
  assert.equal(resolveUploadsPathFromUrl("/uploads/a%00.png"), null);
  assert.equal(resolveUploadsPathFromUrl("/uploads/"), null);
  assert.equal(resolveUploadsPathFromUrl("/uploads/signatures/sig_a.png"), path.join(TMP, "signatures", "sig_a.png"));
});
