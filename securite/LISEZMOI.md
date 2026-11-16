# Kit sécurité Greenpay — à installer dans chaque projet

Ce dossier `securite/` met en place une **routine de sécurité locale** dans le projet :
les failles sont cherchées sur le PC du développeur, **avant** d'arriver sur nos serveurs.
Aucun agent ne se connecte à un serveur ni à une plateforme Greenpay.

| Moment | Ce qui se passe | Bloque si… |
|---|---|---|
| **Avant chaque commit** | `/securite-commit` dans Claude Code : contrôles automatiques + agent `revue-securite` sur les changements | secret, fichier `.env`, SQL brut dangereux, route non protégée, dépendance vulnérable… |
| **Avant chaque mise en prod** | `/securite-release` : tout le dépôt + revue complète + agent `pentest-local` qui attaque l'appli lancée en local | au moins un point BLOQUANT → verdict NO-GO |

La règle de référence est `securite/CHARTE-SECURITE.md`.

## Contenu

```
securite/
  CHARTE-SECURITE.md        règles de développement sécurisé (lue par Claude dans chaque session)
  check-rapide.sh           contrôles automatiques sans IA (secrets, fichiers interdits, code dangereux, dépendances)
  git-hooks/pre-commit      refuse le commit si check-rapide échoue ou si la revue IA n'a pas validé ce contenu
  config.sh                 réglages (revue IA obligatoire, niveau npm audit)
  env.pentest.example       modèle de .env.pentest (valeurs de TEST pour le pentest local)
  claude/                   agents, commandes et réglages Claude Code (copiés dans .claude/ par l'installeur)
  installer.sh              installation dans le projet
```

## Windows

Tout fonctionne sous Windows avec **Git Bash** (installé avec Git for Windows, et déjà requis par Claude Code).
- Lancer `installer.sh` dans **Git Bash**, pas dans PowerShell ni cmd.
- Ensuite, le contrôle avant commit marche **quel que soit l'outil** utilisé pour commiter (Git Bash, PowerShell,
  VS Code, GitHub Desktop…) : Git exécute toujours ses hooks avec son propre bash.
- Langages couverts : secrets et fichiers interdits pour **tous** les langages ; code dangereux pour
  JavaScript/TypeScript, Python, PHP (et repérage de base pour Java, Go, C#…) ; dépendances avec
  `npm audit` (JS), `pip-audit` (Python), `composer audit` (PHP). Pour les autres langages, c'est l'agent
  `revue-securite` qui vérifie les dépendances.

## Installation (une fois par projet)

1. Copier le dossier `securite/` à la racine du projet.
2. Dans Git Bash, à la racine du projet :
   ```
   bash securite/installer.sh
   ```
3. Installer **gitleaks** (détection de secrets, fortement conseillé) : `winget install gitleaks` ou `scoop install gitleaks`.
   Projets Python : `pip install pip-audit`.
4. Commiter le kit : `git add securite .claude CLAUDE.md .gitignore .gitattributes && git commit -m "Kit securite"`
   (un commit qui ne contient que le kit ne demande pas de revue IA).

**Chaque développeur, après un `git clone`, relance `bash securite/installer.sh`** : git ne recopie pas
l'activation du hook.

## Utilisation au quotidien

```
git add <fichiers>
claude                      # ouvrir Claude Code dans le projet
/securite-commit            # ou : /securite-commit "message du commit"
```

- Verdict **OK** → le commit est autorisé pour ce contenu exact.
- Verdict **BLOQUANT** → Claude explique le problème, le scénario d'attaque et propose la correction.
- Si tu modifies ou ajoutes des fichiers après la revue, relance `/securite-commit`.

## Avant une mise en prod

1. Créer une base de **test** locale (nom contenant `test` ou `pentest`) avec un compte utilisateur et un compte admin de test.
2. `cp securite/env.pentest.example .env.pentest`, puis remplir avec des **valeurs de test**,
   en reprenant tous les noms de variables de `.env.example`.
3. Dans Claude Code : `/securite-release v1.2.0`
4. Lire `securite/rapports/release-AAAA-MM-JJ.md` : **GO** obligatoire pour déployer.

Les rapports (`securite/rapports/`) ne sont pas commités : ils décrivent des failles.

## Urgence

En cas de correctif urgent en production uniquement :
```
SECURITE_URGENCE=1 git commit -m "..."
```
Les contrôles automatiques s'appliquent toujours ; seule la revue IA est sautée. À régulariser avec
`/securite-release` avant la mise en prod. `git commit --no-verify` est interdit.

## Ce que les agents ne font jamais

- se connecter à un serveur (`ssh`, `scp`… sont bloqués dans `.claude/settings.json`) ;
- lire `.env` (bloqué) ou afficher un secret ;
- attaquer autre chose que `127.0.0.1` ;
- utiliser la base de production ou de vraies données clients ;
- déployer.

## Mettre à jour le kit

Remplacer le dossier `securite/` par la nouvelle version, puis relancer `bash securite/installer.sh`.
Si un fichier de `.claude/` a été personnalisé, l'installeur ne l'écrase pas et le signale.
