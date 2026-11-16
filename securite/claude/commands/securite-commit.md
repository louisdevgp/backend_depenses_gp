---
description: Routine sécurité avant commit — contrôles automatiques + revue IA des changements indexés, puis autorise le commit
argument-hint: [message de commit (optionnel)]
---

Applique la routine de sécurité Greenpay avant commit. Réponds en français.

1. Lance `git diff --cached --stat`. Si rien n'est indexé, dis au développeur de faire `git add` et arrête-toi.
2. Lance `bash securite/check-rapide.sh`.
   - S'il y a des **BLOQUANT** : affiche-les, propose les corrections (n'applique rien sans accord), et arrête-toi.
   - Note les points « À VÉRIFIER » pour la revue.
3. Lance le sous-agent **revue-securite** avec le périmètre **indexe**, en lui transmettant les points « À VÉRIFIER » du script.
4. Présente le résultat au développeur : tableau des problèmes et corrections.
   - Si **`VERDICT: BLOQUANT`** : ne valide pas. Propose d'appliquer les corrections (seulement s'il accepte),
     puis, après correction et `git add`, recommence à l'étape 1.
   - Si **`VERDICT: OK`** : enregistre la validation pour ce contenu exact :
     `git write-tree > "$(git rev-parse --git-dir)/securite-revue-ok"`
5. Si un message de commit est fourni ($ARGUMENTS), fais le commit avec ce message. Sinon, dis au développeur
   qu'il peut commiter (`git commit`). Si des fichiers sont ajoutés ou modifiés après la validation, il faudra relancer `/securite-commit`.

Interdit : `git commit --no-verify`, écrire le fichier de validation sans verdict OK, lire `.env`.
