import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SqlResponse } from '../bridge/types.js';
import { envArg, requireFreshBackup, runTool, type ToolContext } from './common.js';

interface OptionGetResponse extends SqlResponse {
  found: boolean;
  value?: unknown;
  serialized?: boolean;
  decoded?: boolean;
  autoload?: string;
  /** Au-delà de 2 Mo (I5) : valeur non renvoyée, ni désérialisée côté pont. */
  truncated?: boolean;
  bytes?: number;
}

interface OptionSetResponse extends SqlResponse {
  dry_run: boolean;
  previous_serialized: boolean;
  /** Écriture réelle uniquement (hors dry_run). */
  affected?: number;
  /** dry_run uniquement : aucun DML exécuté, impact calculé à partir d'une simple lecture. */
  would_affect?: number;
  op?: 'insert' | 'update';
}

export function registerOptionTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('wp_option_get', {
    description: 'Lit une ligne de la table `<tablePrefix>options`, par nom. Une valeur sérialisée PHP est décodée '
      + 'automatiquement (decoded=true) sauf si elle contient un objet, auquel cas la valeur brute est renvoyée '
      + '(decoded=false, serialized=true). Lecture directe en base : le cache d\'objet WordPress peut différer.',
    inputSchema: { env: envArg, name: z.string().min(1) },
  }, ({ env, name }) => runTool(ctx, 'wp_option_get', env, {}, async (e) => {
    const res = await ctx.call<OptionGetResponse>(e, 'option.get', { name });
    return { result: res };
  }));

  server.registerTool('wp_option_set', {
    description: 'Écrit une ligne de la table `<tablePrefix>options`. Exige allowWrite, confirm = nom de '
      + 'l\'environnement et, hors dry_run, un backup_ref (db_backup_table) de moins de 30 min sur cette table. '
      + 'Les tableaux JSON sont sérialisés en PHP (comme une option existante déjà sérialisée) ; les scalaires '
      + 'suivent la convention WordPress (false/null → \'\', true → \'1\'). create=true crée l\'option (autoload '
      + '\'no\') si elle n\'existe pas encore. dry_run (défaut) : aucune écriture, impact calculé à partir d\'une '
      + 'simple lecture (would_affect, op). Écriture directe en base : '
      + 'le cache d\'objet WordPress peut rester périmé après cet appel.',
    inputSchema: {
      env: envArg,
      name: z.string().min(1),
      value: z.any(),
      create: z.boolean().default(false),
      confirm: z.string().describe('Doit être égal au nom de l\'environnement'),
      backup_ref: z.string().optional().describe('backup_ref de db_backup_table sur <tablePrefix>options, < 30 min ; requis hors dry_run'),
      dry_run: z.boolean().default(true),
    },
  }, ({ env, name, value, create, confirm, backup_ref, dry_run }) => runTool(ctx, 'wp_option_set', env, {}, async (e) => {
    if (!e.allowWrite) {
      throw new Error(`écriture SQL désactivée pour l'environnement « ${e.name} » (allowWrite)`);
    }
    if (confirm !== e.name) {
      throw new Error(`confirm doit être égal au nom de l'environnement (« ${e.name} »)`);
    }
    if (!dry_run) {
      const table = `${e.tablePrefix}options`;
      requireFreshBackup(ctx, e, table, backup_ref !== undefined ? [backup_ref] : []);
    }
    const res = await ctx.call<OptionSetResponse>(e, 'option.set', { name, value, create, confirm, dry_run });
    return { result: res, audit: { affected: res.affected ?? res.would_affect } };
  }));
}
