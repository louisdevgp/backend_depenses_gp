const { PrismaClient } = require("@prisma/client");

// Client Prisma unique pour toute l'application.
// password_hash est exclu par défaut de toutes les requêtes (y compris les include imbriqués)
// pour ne jamais renvoyer de hash au client. Les rares requêtes qui en ont besoin
// (login, changement de mot de passe) le réclament explicitement via `omit: { password_hash: false }`.
const prisma = global.prisma || new PrismaClient({
  omit: {
    users: { password_hash: true },
  },
});

if (process.env.NODE_ENV !== "production") global.prisma = prisma;

module.exports = prisma;
