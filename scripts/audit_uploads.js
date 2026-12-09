#!/usr/bin/env node
/**
 * Audit du dossier uploads/ — LECTURE SEULE, ne supprime ni ne modifie rien.
 *
 * Signale :
 *   1. les fichiers dont l'extension n'est pas dans la liste blanche (config/uploads.js) ;
 *   2. les fichiers dont le type réel (premiers octets) n'est pas dans la liste blanche
 *      ou ne correspond pas à l'extension ;
 *   3. les fichiers au contenu suspect (<?php, <script, <%…) ;
 *   4. les fichiers orphelins : présents sur le disque mais référencés nulle part en base
 *      (documents.url, receptions.signature_*_url, validation_steps.signature_url,
 *       signature_sessions.signature_url) — ceux de moins d'une heure sont listés à part
 *      (envoi peut-être en cours : ne pas supprimer) ;
 *   5. les références en base dont le fichier n'existe plus (information).
 *
 * Usage (depuis n'importe quel dossier) :
 *   node back/scripts/audit_uploads.js              rapport lisible
 *   node back/scripts/audit_uploads.js --json       rapport JSON
 *   node back/scripts/audit_uploads.js --sans-base  contrôle du disque seulement (pas de connexion MySQL)
 *
 * Codes de sortie : 0 rien à signaler, 1 au moins un fichier à examiner ou orphelin, 2 audit impossible.
 * La décision de supprimer reste humaine : ce script ne fait que lister.
 */
const path = require("path");
// Même .env que l'application, quel que soit le dossier courant ; aucune valeur n'est affichée.
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
// Sans UPLOAD_DIR : le dossier uploads/ de l'application (back/uploads), pas celui du dossier courant.
if (!process.env.UPLOAD_DIR) process.env.UPLOAD_DIR = path.join(__dirname, "..", "uploads");
const fs = require("fs");
const { uploadDir, typeForExtension } = require("../src/config/uploads");
const { detectFileType } = require("../src/utils/fileSignature");

const args = new Set(process.argv.slice(2));
const AS_JSON = args.has("--json");
const WITHOUT_DB = args.has("--sans-base");
const RECENT_MS = 60 * 60 * 1000;

// Motifs cherchés dans les 64 premiers Ko. Pour un fichier binaire reconnu (pdf/png/jpg/docx), seul « <?php »
// est retenu : les motifs courts (« <?= », « <% ») apparaissent par hasard dans les données compressées.
const SUSPICIOUS_TEXT = [/<\?php/i, /<\?=/, /<script\b/i, /<%[=@]/, /^#!/, /<html\b/i, /<svg\b/i];
const SUSPICIOUS_BINARY = [/<\?php/i];

/** Nom affichable sans risque : échappe retours à la ligne, séquences ANSI, C1, invisibles et bidi. */
function show(s) {
  return JSON.stringify(String(s))
    .slice(1, -1)
    .replace(/[\u007f-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function walk(dir, root = dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (dir === root) throw e;
    out.push({ full: dir, rel: path.relative(root, dir), unreadableDir: e.code || "erreur" });
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) out.push({ full, rel: path.relative(root, full), symlink: true });
    else if (ent.isDirectory()) walk(full, root, out);
    else if (ent.isFile()) out.push({ full, rel: path.relative(root, full) });
  }
  return out;
}

function readSample(full) {
  // O_NOFOLLOW (Linux) : ne suit pas un lien qui aurait remplacé le fichier entre le parcours et la lecture.
  // O_NONBLOCK : une FIFO substituée ne bloque pas l'audit (elle est ensuite écartée par isFile).
  const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error("pas un fichier"), { code: "NOTFILE" });
    if (st.size <= 512 * 1024) {
      const buf = Buffer.alloc(st.size);
      fs.readSync(fd, buf, 0, st.size, 0);
      return { st, buf };
    }
    // gros fichier : début + fin (suffit pour les signatures et le répertoire central ZIP)
    const head = Buffer.alloc(256 * 1024);
    const tail = Buffer.alloc(256 * 1024);
    fs.readSync(fd, head, 0, head.length, 0);
    fs.readSync(fd, tail, 0, tail.length, st.size - tail.length);
    return { st, buf: Buffer.concat([head, tail]) };
  } finally {
    fs.closeSync(fd);
  }
}

/** « /uploads/a.pdf », « http://hote/uploads/a.pdf » → « a.pdf » (chemin relatif à uploads/, séparateur /). */
function relFromUrl(url) {
  if (!url) return null;
  let p = String(url).trim();
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      return null;
    }
  }
  const i = p.indexOf("/uploads/");
  if (i === -1) return null;
  try {
    p = decodeURIComponent(p.slice(i + "/uploads/".length));
  } catch {
    p = p.slice(i + "/uploads/".length);
  }
  return path.posix.normalize(p.replace(/\\/g, "/"));
}

async function referencedFiles() {
  const prisma = require("../src/config/prisma");
  try {
    // Requêtes en lecture seule (findMany + select).
    const [docs, receptions, steps, sessions] = await Promise.all([
      prisma.documents.findMany({ select: { url: true } }),
      prisma.receptions.findMany({
        select: { signature_daf_url: true, signature_directeur_url: true, signature_recu_par_url: true },
      }),
      prisma.validation_steps.findMany({ where: { signature_url: { not: null } }, select: { signature_url: true } }),
      prisma.signature_sessions.findMany({ where: { signature_url: { not: null } }, select: { signature_url: true } }),
    ]);
    const urls = [
      ...docs.map((d) => d.url),
      ...receptions.flatMap((r) => [r.signature_daf_url, r.signature_directeur_url, r.signature_recu_par_url]),
      ...steps.map((s) => s.signature_url),
      ...sessions.map((s) => s.signature_url),
    ];
    const refs = new Set();
    for (const u of urls) {
      const rel = relFromUrl(u);
      if (rel) refs.add(rel);
    }
    return refs;
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  const root = uploadDir();
  // La racine (choisie par l'administrateur) peut être un lien vers un dossier ; les liens à l'intérieur ne sont pas suivis.
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`Dossier introuvable : ${show(root)} (définir UPLOAD_DIR ou lancer depuis le serveur de l'application).`);
    process.exitCode = 2;
    return;
  }
  const files = walk(root);
  const report = {
    dossier: root,
    total: files.length,
    aExaminer: [],
    orphelins: [],
    orphelinsRecents: [],
    manquants: [],
    baseConsultee: !WITHOUT_DB,
  };
  const mtimes = new Map();

  for (const f of files) {
    const relPosix = f.rel.split(path.sep).join("/");
    if (f.unreadableDir) {
      report.aExaminer.push({ fichier: relPosix + "/", raisons: [`dossier illisible (${f.unreadableDir})`] });
      continue;
    }
    if (f.symlink) {
      report.aExaminer.push({ fichier: relPosix, raisons: ["lien symbolique (non suivi)"] });
      continue;
    }
    let st;
    let sample;
    try {
      ({ st, buf: sample } = readSample(f.full));
    } catch (e) {
      report.aExaminer.push({ fichier: relPosix, raisons: [`illisible (${e.code || "erreur"})`] });
      continue;
    }
    mtimes.set(relPosix, st.mtime);
    const ext = path.extname(f.rel).slice(1).toLowerCase();
    const expected = typeForExtension(ext);
    const real = st.size ? detectFileType(sample) : null;
    const raisons = [];
    if (!ext) raisons.push("pas d'extension");
    else if (!expected) raisons.push(`extension hors liste blanche (.${ext})`);
    if (!real) raisons.push(st.size ? "type réel inconnu / hors liste blanche" : "fichier vide");
    else if (expected && real !== expected) raisons.push(`type réel ${real} ≠ extension .${ext}`);
    if (path.basename(f.rel).split(".").length > 2) raisons.push("plusieurs extensions");
    const head = sample.subarray(0, 64 * 1024).toString("latin1");
    const hit = (real ? SUSPICIOUS_BINARY : SUSPICIOUS_TEXT).find((re) => re.test(head));
    if (hit) raisons.push(`contenu suspect (${hit.source})`);
    if (raisons.length) {
      report.aExaminer.push({ fichier: relPosix, taille: st.size, modifie: st.mtime.toISOString(), typeReel: real, raisons });
    }
  }

  if (!WITHOUT_DB) {
    const refs = await referencedFiles();
    const onDisk = new Set(files.filter((f) => !f.unreadableDir).map((f) => f.rel.split(path.sep).join("/")));
    const now = Date.now();
    for (const relPosix of onDisk) {
      if (refs.has(relPosix)) continue;
      const mtime = mtimes.get(relPosix);
      const entry = { fichier: relPosix, modifie: mtime ? mtime.toISOString() : null };
      if (mtime && now - mtime.getTime() < RECENT_MS) report.orphelinsRecents.push(entry);
      else report.orphelins.push(entry);
    }
    for (const r of refs) if (!onDisk.has(r)) report.manquants.push(r);
  }

  if (AS_JSON) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Audit de ${show(report.dossier)} — ${report.total} fichier(s) (lecture seule, rien n'est supprimé)\n`);
    console.log(`À EXAMINER (extension / type réel / contenu) : ${report.aExaminer.length}`);
    for (const x of report.aExaminer) {
      // les raisons contiennent l'extension tirée du nom : échappées elles aussi
      console.log(`  - ${show(x.fichier)}  [${x.raisons.map(show).join(" ; ")}]${x.modifie ? `  modifié ${x.modifie}` : ""}`);
    }
    if (report.baseConsultee) {
      console.log(`\nORPHELINS (sur le disque, absents de la base) : ${report.orphelins.length}`);
      for (const x of report.orphelins) console.log(`  - ${show(x.fichier)}  modifié ${x.modifie}`);
      console.log(`\nORPHELINS RÉCENTS (< 1 h, envoi peut-être en cours — ne pas supprimer) : ${report.orphelinsRecents.length}`);
      for (const x of report.orphelinsRecents) console.log(`  - ${show(x.fichier)}  modifié ${x.modifie}`);
      console.log(`\nRÉFÉRENCÉS EN BASE MAIS ABSENTS DU DISQUE (information) : ${report.manquants.length}`);
      for (const x of report.manquants) console.log(`  - ${show(x)}`);
    } else {
      console.log("\n(Base non consultée : --sans-base — orphelins non calculés.)");
    }
  }
  process.exitCode = report.aExaminer.length || report.orphelins.length ? 1 : 0;
}

main().catch((e) => {
  console.error("Audit interrompu :", e.message);
  process.exitCode = 2;
});
