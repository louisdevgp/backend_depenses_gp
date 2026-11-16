#!/usr/bin/env bash
# =============================================================
#  Greenpay - Controles de securite automatiques (sans IA)
#  bash securite/check-rapide.sh          -> fichiers indexes (avant commit)
#  bash securite/check-rapide.sh --tout   -> tout le depot (avant mise en prod)
#  Code retour 1 s'il y a au moins un BLOQUANT.
#  N'affiche jamais la valeur d'un secret : seulement le fichier et le type.
# =============================================================
set -u
RACINE=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "Pas dans un depot git"; exit 1; }
cd "$RACINE" || exit 1
[ -f securite/config.sh ] && . securite/config.sh
NPM_NIVEAU=${NPM_NIVEAU:-high}

MODE=indexe; [ "${1:-}" = "--tout" ] && MODE=tout
BLOQ=0; ALERTE=0
bloque() { echo "  [BLOQUANT]    $*"; BLOQ=$((BLOQ+1)); }
alerte() { echo "  [A VERIFIER]  $*"; ALERTE=$((ALERTE+1)); }
TMP=$(mktemp 2>/dev/null || echo "/tmp/gp_check_$$"); trap 'rm -f "$TMP"' EXIT

if [ "$MODE" = tout ]; then FICHIERS=$(git ls-files)
else FICHIERS=$(git diff --cached --name-only --diff-filter=ACMR); fi
[ -n "$FICHIERS" ] || { echo "Securite : aucun fichier a verifier."; exit 0; }
echo "Securite Greenpay - controles automatiques ($MODE)"

# lignes ajoutees (mode indexe) ou fichier entier (mode tout)
contenu() {
  if [ "$MODE" = tout ]; then cat -- "$1" 2>/dev/null
  else git diff --cached -U0 -- "$1" | grep '^+' | grep -v '^+++'; fi
}
# fichiers texte a analyser (hors kit securite, dependances, binaires, docs)
a_analyser() {
  case "$1" in
    securite/*|.claude/*|*node_modules/*|*vendor/*|*.min.js|*.map|*.md|*.lock|package-lock.json|yarn.lock|pnpm-lock.yaml) return 1;;
  esac
  [ -f "$1" ] && grep -Iq . "$1" 2>/dev/null
}
est_code() { case "$1" in *.js|*.ts|*.mjs|*.cjs|*.jsx|*.tsx|*.vue|*.py|*.php|*.java|*.kt|*.go|*.rb|*.cs|*.yml|*.yaml|*.json|*.xml|*.properties|*.conf|*.sh|*.ps1) return 0;; esac; return 1; }
cherche() { contenu "$1" | grep -Eq -- "$2"; }      # sensible a la casse
cherchei() { contenu "$1" | grep -Eiq -- "$2"; }    # insensible a la casse

# ------------------------------------------------------------- 1
echo "== 1. Fichiers interdits dans git"
while IFS= read -r f; do
  [ -n "$f" ] || continue
  b=$(basename -- "$f")
  case "$b" in
    .env.example|.env.sample|.env.template|env.pentest.example) ;;
    .env|.env.*|*.pem|*.key|*.p12|*.pfx|*.jks|*.kdbx|id_rsa*|id_ed25519*|id_ecdsa*|id_dsa*)
      bloque "$f : fichier secret (ne doit jamais etre dans git)";;
    *.sql|*.dump|*.sql.gz|*.bak)
      alerte "$f : export de base ou sauvegarde ? (donnees clients interdites dans git)";;
  esac
  case "$f" in
    *upload*/*.php|*upload*/*.phtml|*public*/*.php|*storage*/*.php)
      bloque "$f : fichier PHP dans un dossier public / upload";;
  esac
done <<< "$FICHIERS"

# ------------------------------------------------------------- 2
echo "== 2. Secrets dans le code"
if command -v gitleaks >/dev/null 2>&1; then
  if [ "$MODE" = tout ]; then gitleaks detect --redact --no-banner >"$TMP" 2>&1; RC=$?
  else gitleaks protect --staged --redact --no-banner >"$TMP" 2>&1; RC=$?; fi
  if [ $RC -eq 1 ]; then
    bloque "gitleaks a trouve des secrets (valeurs masquees ci-dessous)"
    grep -E "^(Finding|Secret|RuleID|File|Line|Commit):" "$TMP" | sed 's/^/                 /' | head -40
  elif [ $RC -ne 0 ]; then alerte "gitleaks n'a pas pu s'executer (code $RC)"; fi
else
  alerte "gitleaks non installe : seule la detection simplifiee est active (voir LISEZMOI)"
fi
while IFS= read -r f; do
  [ -n "$f" ] && a_analyser "$f" || continue
  case "$(basename -- "$f")" in .env.example|.env.sample|.env.template|env.pentest.example) continue;; esac
  cherche  "$f" '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----'                                   && bloque "$f : cle privee"
  cherchei "$f" '(mysql|mariadb|postgres(ql)?|mongodb(\+srv)?|redis|amqps?|mssql)://[^:/@[:space:]]+:[^@[:space:]$]+@' \
                                                                                           && bloque "$f : URL de base de donnees avec mot de passe"
  cherche  "$f" 'AKIA[0-9A-Z]{16}'                                                         && bloque "$f : cle AWS"
  cherche  "$f" '(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})' \
                                                                                           && bloque "$f : jeton d'API (GitHub / OpenAI / Slack...)"
  cherche  "$f" 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.'                           && bloque "$f : jeton JWT en dur"
  cherchei "$f" '(password|passwd|pwd|mdp|secret|token|api_?key|apikey|client_secret)["'\'']?[[:space:]]*[:=][[:space:]]*["'\''][^"'\''[:space:]$]{8,}["'\'']' \
                                                                                           && alerte "$f : mot de passe / secret ecrit en dur ?"
done <<< "$FICHIERS"

# ------------------------------------------------------------- 3
echo "== 3. Code dangereux"
while IFS= read -r f; do
  [ -n "$f" ] && a_analyser "$f" && est_code "$f" || continue
  # BLOQUANTS
  cherchei "$f" 'SKIP_VERIFY[[:space:]]*[=:][[:space:]]*["'\'']?(1|true)'              && bloque "$f : verification de signature desactivee (*_SKIP_VERIFY)"
  cherche  "$f" '\$(queryRawUnsafe|executeRawUnsafe)'                                   && bloque "$f : requete SQL brute non securisee (Prisma *Unsafe)"
  cherche  "$f" 'NOPASSWD'                                                              && bloque "$f : sudo sans mot de passe (NOPASSWD)"
  cherche  "$f" 'app\.run\([^)]*debug[[:space:]]*=[[:space:]]*True'                      && bloque "$f : Flask en mode debug"
  cherchei "$f" 'algorithms?["'\'']?[[:space:]]*[:=][[:space:]]*\[?[[:space:]]*["'\'']none' && bloque "$f : JWT avec algorithme none"
  # A VERIFIER
  cherche  "$f" '(^|[^.A-Za-z_])eval\(|new Function\('                                   && alerte "$f : eval / new Function"
  cherche  "$f" 'child_process|os\.system\(|shell[[:space:]]*=[[:space:]]*True'          && alerte "$f : execution de commande systeme"
  cherche  "$f" 'rejectUnauthorized[[:space:]]*:[[:space:]]*false|verify[[:space:]]*=[[:space:]]*False' \
                                                                                        && alerte "$f : verification TLS desactivee"
  cherche  "$f" 'origin[[:space:]]*:[[:space:]]*["'\'']\*["'\'']|Allow-Origin["'\'']?[[:space:]]*[:,][[:space:]]*["'\'']\*|cors\(\)' \
                                                                                        && alerte "$f : CORS ouvert a tous (*)"
  cherchei "$f" 'f["'\''][^"'\'']*(select|insert|update|delete)[^"'\'']*\{'               && alerte "$f : SQL construit avec une f-string"
  cherchei "$f" '`[^`]*(select |insert into|update |delete from)[^`]*\$\{'                && alerte "$f : SQL construit avec \${} (gabarit JS)"
  cherchei "$f" '["'\''][[:space:]]*(select|insert into|update|delete from) [^"'\'']*["'\''][[:space:]]*\+' \
                                                                                        && alerte "$f : SQL construit par concatenation"
  cherche  "$f" '(data|values)[[:space:]]*:[[:space:]]*(req\.body|request\.(json|form))([^.A-Za-z_]|$)|\*\*request\.(json|form)' \
                                                                                        && alerte "$f : objet de requete entier envoye a la base (affectation de masse)"
  cherche  "$f" '\.(get|post|put|patch|delete)\([[:space:]]*["'\''`][^"'\''`]*["'\''`][[:space:]]*,[[:space:]]*(async[[:space:]]*)?(\(?[[:space:]]*req|[A-Za-z_$][A-Za-z0-9_$.]*[[:space:]]*\))' \
                                                                                        && alerte "$f : route sans middleware visible -> verifier qu'elle est protegee (router.use(isAuthenticated) ?)"
done <<< "$FICHIERS"

# ------------------------------------------------------------- 4
echo "== 4. Dependances"
if [ "$MODE" = tout ] || grep -Eq '(^|/)package(-lock)?\.json$' <<< "$FICHIERS"; then
  if [ -f package-lock.json ] && command -v npm >/dev/null 2>&1; then
    if npm audit --audit-level="$NPM_NIVEAU" --omit=dev >"$TMP" 2>&1; then echo "  npm audit : OK"
    else bloque "npm audit : vulnerabilites de niveau $NPM_NIVEAU ou plus (lancer 'npm audit' pour le detail)"; tail -5 "$TMP" | sed 's/^/                 /'; fi
  elif [ -f package.json ]; then alerte "package-lock.json absent ou npm indisponible : dependances non verifiees"; fi
fi
if [ "$MODE" = tout ] || grep -Eq '(^|/)requirements[^/]*\.txt$' <<< "$FICHIERS"; then
  for r in requirements*.txt; do
    [ -f "$r" ] || continue
    if command -v pip-audit >/dev/null 2>&1; then
      if pip-audit -r "$r" --progress-spinner off >"$TMP" 2>&1; then echo "  pip-audit $r : OK"
      else bloque "pip-audit $r : dependances vulnerables"; tail -8 "$TMP" | sed 's/^/                 /'; fi
    else alerte "pip-audit non installe : $r non verifie (pip install pip-audit)"; fi
  done
fi

if [ "$MODE" = tout ] || grep -Eq '(^|/)composer\.(json|lock)$' <<< "$FICHIERS"; then
  if [ -f composer.lock ]; then
    if command -v composer >/dev/null 2>&1; then
      if composer audit --no-dev --locked >"$TMP" 2>&1; then echo "  composer audit : OK"
      else bloque "composer audit : dependances PHP vulnerables"; tail -8 "$TMP" | sed 's/^/                 /'; fi
    else alerte "composer absent : dependances PHP non verifiees"; fi
  fi
fi
if [ "$MODE" = tout ] && { [ -f pom.xml ] || ls build.gradle* >/dev/null 2>&1; }; then
  alerte "projet Java : dependances a verifier par l'agent revue-securite (pas d'outil automatique installe)"
fi

# ------------------------------------------------------------- bilan
echo "------------------------------------------------------------"
echo "Bilan : $BLOQ bloquant(s), $ALERTE point(s) a verifier"
if [ $BLOQ -gt 0 ]; then echo "=> REFUSE : corrige les points BLOQUANTS (voir securite/CHARTE-SECURITE.md)"; exit 1; fi
echo "=> OK"
exit 0
