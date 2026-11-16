#!/usr/bin/env bash
# =============================================================
#  Greenpay - Installation du kit securite dans le projet courant
#  Usage (a la racine du projet, apres avoir copie le dossier securite/) :
#     bash securite/installer.sh
#  A relancer sur chaque nouveau clone du projet (le hook git n'est pas copie par git clone).
# =============================================================
set -u
RACINE=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "ERREUR : lance-moi dans un depot git"; exit 1; }
cd "$RACINE" || exit 1
[ -f securite/check-rapide.sh ] || { echo "ERREUR : dossier securite/ introuvable a la racine"; exit 1; }
echo "Installation du kit securite dans : $RACINE"

# 1. Agents et commandes Claude Code
mkdir -p .claude/agents .claude/commands securite/rapports
for src in securite/claude/agents/*.md securite/claude/commands/*.md; do
  dst=".claude/${src#securite/claude/}"
  if [ -f "$dst" ] && ! git diff --no-index --quiet -- "$src" "$dst" >/dev/null 2>&1; then echo "  ! $dst existe deja et differe : non remplace (compare-le avec $src)"
  else cp "$src" "$dst"; echo "  + $dst"; fi
done
if [ -f .claude/settings.json ]; then
  if ! grep -q 'Bash(ssh:\*)' .claude/settings.json; then
    echo "  ! .claude/settings.json existe deja : ajoute a la main les regles de securite/claude/settings.json"
  else echo "  = .claude/settings.json deja configure"; fi
else cp securite/claude/settings.json .claude/settings.json; echo "  + .claude/settings.json"; fi

# 2. CLAUDE.md : charte chargee dans chaque session Claude Code
if ! grep -qs 'securite/CHARTE-SECURITE.md' CLAUDE.md; then
  printf '\n## Securite\nRespecter la charte de developpement securise : @securite/CHARTE-SECURITE.md\nAvant chaque commit : /securite-commit. Avant chaque mise en prod : /securite-release.\n' >> CLAUDE.md
  echo "  + CLAUDE.md : charte referencee"
fi

# 3. .gitignore
touch .gitignore
for l in '.env' '.env.*' '!.env.example' '.env.pentest' '*.pem' '*.key' 'securite/rapports/'; do
  grep -qxF "$l" .gitignore || { echo "$l" >> .gitignore; echo "  + .gitignore : $l"; }
done
if git ls-files --error-unmatch .env >/dev/null 2>&1; then
  echo "  !!! .env est DEJA suivi par git : git rm --cached .env  puis changer tous les secrets qu'il contient"
fi

# Windows : garder les scripts en fins de ligne LF (sinon bash echoue avec \r)
touch .gitattributes
for l in 'securite/*.sh text eol=lf' 'securite/git-hooks/* text eol=lf'; do
  grep -qxF "$l" .gitattributes || { echo "$l" >> .gitattributes; echo "  + .gitattributes : $l"; }
done

# 4. Hook git avant commit
chmod +x securite/check-rapide.sh securite/git-hooks/* 2>/dev/null
ACTUEL=$(git config core.hooksPath || true)
if [ -n "$ACTUEL" ] && [ "$ACTUEL" != "securite/git-hooks" ]; then
  echo "  ! core.hooksPath vaut deja '$ACTUEL' (husky ?) : ajoute 'bash securite/git-hooks/pre-commit' dans ton hook pre-commit"
else
  git config core.hooksPath securite/git-hooks; echo "  + hook pre-commit active (core.hooksPath=securite/git-hooks)"
fi

# 5. Outils
echo
echo "Outils :"
for t in gitleaks npm pip-audit curl; do
  if command -v "$t" >/dev/null 2>&1; then echo "  OK  $t"; else echo "  --  $t absent"; fi
done
command -v gitleaks >/dev/null 2>&1 || echo "      gitleaks (fortement conseille) : winget install gitleaks  |  scoop install gitleaks  |  https://github.com/gitleaks/gitleaks/releases"
[ -n "$(ls requirements*.txt 2>/dev/null)" ] && ! command -v pip-audit >/dev/null 2>&1 && echo "      pip-audit : pip install pip-audit"
echo
echo "Termine. Pense a commiter : securite/  .claude/  CLAUDE.md  .gitignore  .gitattributes"
