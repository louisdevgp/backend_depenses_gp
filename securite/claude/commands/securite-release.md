---
description: Routine sécurité avant mise en prod — analyse complète, dépendances, revue IA depuis la dernière release, pentest local. Verdict GO / NO-GO.
argument-hint: [version visée, ex. v1.11.0]
---

Applique la routine de sécurité Greenpay avant mise en production (version visée : $ARGUMENTS). Réponds en français.
Tu ne déploies rien et tu ne te connectes à aucun serveur : la mise en prod reste faite par l'équipe.

1. Contexte : branche (`git branch --show-current`), dernier tag (`git describe --tags --abbrev=0`), `git status --short`.
   S'il y a des modifications non commitées, signale-le (le rapport porte sur le dernier commit).
2. Lance `bash securite/check-rapide.sh --tout` (tout le dépôt, historique git compris pour les secrets, dépendances).
3. Lance le sous-agent **revue-securite** avec le périmètre **release** (changements depuis le dernier tag + carte complète des routes).
4. Lance le sous-agent **pentest-local**. S'il s'arrête sur une condition de préparation (`.env.pentest` manquant ou non conforme), relaie la demande au développeur : le verdict ne peut pas être GO sans pentest.
5. Écris `securite/rapports/release-AAAA-MM-JJ.md` :

```
# Contrôle sécurité avant mise en prod — <projet> <version> — <date>
Commit : <hash court>   Dernière release : <tag>

## Verdict : GO / NO-GO
## Points BLOQUANTS (doivent être corrigés)
## Points IMPORTANTS (à corriger avant la prochaine release — responsable, échéance)
## Résultats : contrôles automatiques / revue IA / pentest local
## Carte des routes
## Liste de contrôle du déploiement
- [ ] .env de prod : chmod 600, aucun secret exposé depuis la dernière release (sinon les changer)
- [ ] compte MySQL dédié à l'appli, droits minimum, connexion 127.0.0.1
- [ ] NODE_ENV=production / Flask debug=False
- [ ] l'appli écoute sur 127.0.0.1, uniquement accessible via nginx en HTTPS
- [ ] aucun port applicatif ouvert dans le pare-feu
- [ ] *_SKIP_VERIFY absents ou à 0
```

6. **GO** uniquement si : 0 BLOQUANT dans les contrôles automatiques, la revue IA **et** le pentest.
   Termine par le chemin du rapport et le verdict.
