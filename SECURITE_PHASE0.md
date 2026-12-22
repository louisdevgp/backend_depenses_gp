# Sécurité — Phase 0 (branche `securite/phase-0`)

Corrections urgentes issues de l'audit du 2026-11-05. Aucun changement de schéma Prisma, aucune migration.

## Ce qui change

| # | Problème | Correction |
|---|----------|-----------|
| 1 | `password_hash` renvoyé dans les réponses API (via `include: { users: true }`) | Exclusion globale dans `config/prisma.js` (`omit`). Seuls login et changement de mot de passe le relisent explicitement. Les 10 `new PrismaClient()` isolés utilisent maintenant le client partagé. |
| 2 | `POST /api/auth/register` public | Route supprimée (les comptes sont créés par l'admin via `POST /api/users`). |
| 3 | `/uploads` servi sans authentification | Service statique retiré. Les fichiers passent par `GET /api/documents/:id/download`. |
| 4 | Documents lisibles/listables par tout utilisateur connecté | Lecture = droit de voir la demande (ou la réception) rattachée, même règle que la fiche demande. Liste sans filtre réservée à l'admin. Ajout/suppression : le rôle (ex. DIRECTEUR) ne suffit plus, il faut aussi voir la demande. |
| 5 | Upload : extension du client conservée, type MIME du client renvoyé au téléchargement | Extension imposée par le serveur selon le type autorisé ; téléchargement avec type déterminé côté serveur, `nosniff`, `attachment` pour tout ce qui n'est pas PDF/image. |
| 6 | Contrôle de propriété comparant id agent et id utilisateur (IDOR possible) | Branches `isOwnerByUserIdFallback` supprimées (lecture et modification de demande). **Correctif incomplet en phase 0** : une 3ᵉ occurrence (`isOwnerByUserId` dans la branche « demandeur sans compte » de `assertCanEditDemande`) avait été manquée ; corrigée le 2026-11-16 suite au contrôle de release (point I3). |
| 7 | Routes sans contrôle : audit-logs, conditions-paiement, `validations/demande/:id`, `validations/uuid/:uuid`, `validations/done-by-demande/:uuid`, `demandes/by-demandeur/:id` | audit-logs et conditions-paiement (non utilisées par le front) réservées à `PERMISSIONS_MANAGE`. Les autres exigent le droit de voir la demande / filtrent par périmètre. |
| 8 | Actions engageantes possibles sans Firma ni OTP (`/validations/:id/approve`, `POST /demandes`, `/paiements/pay`, `POST /receptions`, visas) | Routes directes bloquées (403 `SIGNATURE_REQUIRED`) sauf `ALLOW_ACTIONS_WITHOUT_SIGNATURE=1`. **Exception (2026-12-22)** : `POST /demandes` reste directe, car le front crée les demandes par cette route (il n'appelle pas `/demandes/signature/*`) ; le blocage avait rendu la création impossible en prod. Statut et circuit restent imposés par le serveur. À trancher avant la prochaine release : passer le front au parcours signé et remettre le blocage, ou assumer l'exception. |
| 9 | Pas de limitation de tentatives | Login 10/15 min (IP+email), mot de passe oublié/reset 5/15 min, vérification OTP 10/15 min + invalidation du code après 5 erreurs. |
| 10 | Changement de mot de passe obligatoire contournable à la 2e connexion | `last_login_at` n'est plus renseigné tant que le mot de passe temporaire n'est pas changé. |
| 11 | Compte désactivé gardant l'accès jusqu'à expiration du JWT | Le middleware `auth` vérifie `is_active` / `deleted_at` (cache 30 s). |
| 12 | Code OTP / token de reset renvoyés dans la réponse si `NODE_ENV` absent | Exposition seulement si `AUTH_DEV_EXPOSE_TOKENS=1` **et** hors production. |
| 13 | CORS ouvert (`*`), y compris Socket.IO | Origines limitées à `CORS_ORIGINS` (sinon `FRONTEND_URL`). |
| 14 | Erreurs Prisma renvoyées au client en 400 | Erreurs Prisma → 500 « Erreur serveur » (détail dans les logs) ; `statusCode` respecté. |
| 15 | Configuration dangereuse silencieuse | `config/securityCheck.js` liste au démarrage les réglages à corriger. |
| 16 | `ngrok.exe`, `uploads/`, `tmp/` versionnés ; pas de modèle `.env` | Retirés de l'index git (fichiers conservés sur disque) ; `.env.example` versionné et complété. |

## À faire sur le serveur de production AVANT de déployer

1. **`NODE_ENV=production`**.
2. **QR codes** : copier la valeur *actuelle* de `JWT_ACCESS_SECRET` dans `SIGNATURE_SECRET` (sinon les QR déjà imprimés ne se vérifient plus).
3. **Nouveaux secrets JWT** (≥ 32 caractères, distincts) :
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` — tous les utilisateurs devront se reconnecter.
4. **`FIRMA_WEBHOOK_SKIP_VERIFY=0`** et vérifier que `FIRMA_WEBHOOK_SECRET` est bien celui configuré chez Firma (tester un webhook après déploiement).
5. **CORS** : `CORS_ORIGINS` = l'URL exacte du front telle que le navigateur l'affiche (schéma + domaine + port, sans `/` final). Plusieurs valeurs séparées par des virgules si le front est joignable par plusieurs adresses. **Si elle est fausse, le front ne pourra plus appeler l'API.**
6. Derrière nginx/proxy : `TRUST_PROXY=1`.
7. Ne pas définir `ALLOW_ACTIONS_WITHOUT_SIGNATURE` ni `AUTH_DEV_EXPOSE_TOKENS`.
8. Au démarrage, le log ne doit plus afficher de bloc `[securite] … point(s) de configuration à corriger`.

## Tests après déploiement

- Connexion, première connexion avec mot de passe temporaire (doit forcer le changement à chaque connexion jusqu'au changement).
- Ouvrir un document depuis une demande, un paiement, une réception (en demandeur, valideur, comptable).
- Un utilisateur sans lien avec une demande → 403 sur `/api/documents/:id/download`.
- Création de demande, validation, paiement, réception, visas : parcours signé Firma OK.
- Notifications temps réel (Socket.IO) toujours reçues (vérifie CORS).

## Hors périmètre (phase 1)

- `validation_stop_role` modifiable par n'importe quel valideur (peut retirer l'étape DG).
- Mises à jour budgétaires non atomiques, doubles validations/paiements concurrents.
- Purge de l'historique git (`ngrok.exe` et documents réels dans les anciens commits) : nécessite une réécriture d'historique + push forcé, à décider.
- Dumps SQL non chiffrés dans le dossier `BACKEND/`.
