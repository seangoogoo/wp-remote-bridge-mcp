import { defineConfig } from 'vitest/config';

// Fichiers en série : les tests d'intégration partagent la base locale et mysql.general_log
// (countQueriesWith), global au serveur ; en parallèle, un fichier compterait les requêtes d'un autre.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], fileParallelism: false } });
