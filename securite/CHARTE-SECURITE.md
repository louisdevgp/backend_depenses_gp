# Charte de développement sécurisé — Greenpay

Cette charte s'applique à **tous les projets** Greenpay (API Node/Express, applis Python/Flask, fronts).
Elle est vérifiée automatiquement avant chaque commit (`securite/check-rapide.sh` + agent `revue-securite`)
et avant chaque mise en prod (`/securite-release`).

Niveaux de gravité utilisés par les agents :

| Gravité | Définition | Effet |
|---|---|---|
| **BLOQUANT** | Exploitable **sans compte**, ou expose des secrets, des données clients, de l'argent, ou donne un accès au serveur | Commit / mise en prod refusés |
| **IMPORTANT** | Exploitable par un utilisateur connecté (élévation de droits, accès aux données d'un autre), ou affaiblit une défense | À corriger avant la prochaine release |
| **À AMÉLIORER** | Bonne pratique non respectée, sans exploitation directe | À planifier |

> Rappel de l'incident de novembre 2026 : sur l'API livraisons, les routes `register`, `updateUser`,
> `getAllUsers`, `delete/:id` étaient accessibles **sans authentification**. Un attaquant a créé des comptes,
> modifié les rôles des administrateurs et récupéré la liste des utilisateurs. C'est l'exemple type d'un **BLOQUANT**.

---

## 1. Authentification et autorisation

1.1 **Toute route est protégée par défaut.** Les seules routes publiques sont listées explicitement
(ex. `login`, `forgot-password`, `reset-password/:token`, callbacks opérateurs signés).

```js
// Express : routes publiques d'abord, puis protection de TOUT le reste
router.post('/login', login);
router.post('/forgot-password', forgotPassword);
router.post('/reset-password/:token', resetPassword);

router.use(isAuthenticated);          // tout ce qui suit exige un jeton valide
router.get('/getAllUsers', requireAdmin, getAllUsers);
```

```python
# Flask : protéger par défaut avec before_request, liste blanche explicite
PUBLIC = {"auth.login", "auth.forgot_password", "auth.reset_password", "static"}

@app.before_request
def exiger_connexion():
    if request.endpoint not in PUBLIC and not utilisateur_connecte():
        abort(401)
```

1.2 **Les routes d'administration vérifient le rôle** (`requireAdmin` / décorateur), pas seulement la connexion.

1.3 **Contrôle de propriété (IDOR)** : un utilisateur ne lit / modifie / supprime que ses propres objets,
sauf rôle explicite. Ne jamais faire confiance à un `id` venant de l'URL ou du corps sans vérifier qu'il lui appartient.

1.4 **Pas d'auto-inscription** (`register` public) sauf décision écrite. La création de comptes est réservée aux administrateurs.

1.5 **JWT** : secret aléatoire ≥ 32 caractères (dans `.env`), algorithme imposé à la vérification
(`jwt.verify(token, secret, { algorithms: ['HS256'] })`), expiration courte (≤ 8 h), jamais `alg: none`.
Après une fuite : changer le secret (tous les jetons sont invalidés).

1.6 **Mots de passe** : `bcrypt` (coût ≥ 10) ou `argon2`. Jamais en clair, jamais en MD5/SHA1.
Le hash n'est **jamais renvoyé** dans une réponse API.

1.7 **Réinitialisation de mot de passe** : jeton aléatoire (≥ 32 octets), usage unique, expiration ≤ 30 min,
même message que l'email existe ou non (pas d'énumération).

## 2. Entrées utilisateur

2.1 **Valider toutes les entrées** (type, longueur, format) : `zod` / `joi` / `express-validator` ; Python : `pydantic` / `marshmallow`.

2.2 **Pas d'affectation de masse** : ne jamais passer `req.body` / `request.json` entier à la base.
Lister les champs autorisés — un utilisateur ne doit jamais pouvoir envoyer `role`, `is_admin`, `is_deleted`, `solde`…

```js
// INTERDIT : prisma.users.update({ where: { id }, data: req.body })
const { fullname, email } = req.body;   // champs autorisés seulement
await prisma.users.update({ where: { id_user: id }, data: { fullname, email } });
```

2.3 **Requêtes SQL paramétrées uniquement.**
Interdit : concaténation, gabarits `${}`, f-strings, `$queryRawUnsafe`, `$executeRawUnsafe`.

```python
cursor.execute("SELECT * FROM pm WHERE ville = %s", (ville,))   # OK
cursor.execute(f"SELECT * FROM pm WHERE ville = '{ville}'")      # INTERDIT
```

2.4 **Pas d'exécution de code ou de commande avec une entrée utilisateur** : `eval`, `new Function`,
`child_process.exec`, `os.system`, `subprocess(..., shell=True)`.

2.5 **Sorties** : échapper le HTML (les moteurs de gabarits le font par défaut — ne pas utiliser `|safe`, `innerHTML`, `dangerouslySetInnerHTML` avec des données utilisateur).

## 3. Fichiers et uploads

3.1 Liste blanche d'extensions **et** de types MIME ; taille maximale.
3.2 Renommer le fichier (nom aléatoire), stocker **hors du dossier web public**.
3.3 Jamais de fichier exécutable (`.php`, `.phtml`, `.js`, `.sh`, `.py`…) dans un dossier servi par nginx.
3.4 Servir les fichiers via une route contrôlée (authentification + propriété), pas en accès direct.

## 4. Secrets

4.1 **Aucun secret dans le code ni dans git** : mots de passe, clés API, secrets JWT, URL de base avec mot de passe, clés privées.
4.2 Les secrets sont dans `.env` (jamais commité, `chmod 600` sur le serveur). `.env.example` contient les **noms** des variables, sans valeurs réelles.
4.3 Un secret qui a été commité, affiché dans un log ou envoyé par message est **considéré comme volé** : le changer.
4.4 Les développeurs ne gardent **pas** le `.env` de production sur leur PC.

## 5. Base de données

5.1 **Un compte MySQL par application**, limité à sa base, avec les droits minimum (lecture seule si l'appli ne fait que lire).
5.2 Jamais `root` ni un compte partagé entre applis.
5.3 Connexion via `127.0.0.1` ; le port 3306 n'est jamais ouvert sur Internet.

## 6. HTTP et exposition

6.1 L'application écoute sur `127.0.0.1` et passe par **nginx en HTTPS**. Aucun port applicatif ouvert directement sur Internet.
6.2 En-têtes de sécurité : `helmet()` (Express) / `flask-talisman` ou en-têtes nginx.
6.3 **CORS** : liste blanche des domaines (`https://*.greenpayci.com` utilisés réellement). Jamais `origin: '*'` avec des cookies/jetons, jamais `cors()` sans options.
6.4 **Limite de requêtes** (`express-rate-limit` / `flask-limiter`) sur `login`, `forgot-password`, `register`, et sur les API publiques.
6.5 **Mode production** : `NODE_ENV=production`, Flask `debug=False`. Messages d'erreur génériques, jamais de trace de pile renvoyée au client.
6.6 Pas de route de debug, de test ou d'admin oubliée (`/test`, `/debug`, `/phpinfo`, `/seed`…).

## 7. Callbacks et webhooks (Orange Money, MTN, partenaires)

7.1 Vérifier la **signature** ou le secret partagé de chaque notification ; liste blanche d'IP si l'opérateur la fournit.
7.2 Aucun drapeau de type `*_SKIP_VERIFY=1` en production.
7.3 Traitement **idempotent** (une même notification rejouée ne crédite pas deux fois).
7.4 Toujours revérifier le statut d'une transaction auprès de l'opérateur avant de la considérer payée.

## 8. Journalisation

8.1 Journaliser : connexions (réussies / échouées), créations de comptes, changements de rôle, suppressions, actions d'administration — avec l'utilisateur, l'IP et l'heure.
8.2 Ne jamais journaliser : mots de passe, jetons, secrets, numéros de carte, codes OTP.

## 9. Dépendances

9.1 Fichier de verrouillage commité (`package-lock.json`, `requirements.txt` avec versions fixées).
9.2 Avant chaque mise en prod : `npm audit --omit=dev` / `pip-audit` sans vulnérabilité **haute** ou **critique**.
9.3 Pas de paquet inconnu ou peu maintenu sans vérification (typosquatting).

## 10. Déploiement

10.1 L'appli tourne sous un utilisateur non root (pm2 / gunicorn sous `debian`, pas `root`).
10.2 `.env` en `chmod 600`, propriétaire l'utilisateur de l'appli.
10.3 Les mises en prod passent par la routine `/securite-release` (verdict GO obligatoire).
10.4 Les agents IA ne se connectent **jamais** aux serveurs : ils travaillent uniquement sur le code et l'appli lancée en local.
