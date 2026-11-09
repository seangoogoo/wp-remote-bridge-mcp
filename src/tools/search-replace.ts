import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SqlResponse } from '../bridge/types.js';
import { envArg, requireFreshBackup, runTool, type ToolContext } from './common.js';

interface SearchReplaceResponse extends SqlResponse {
  rows_scanned: number;
  rows_changed: number;
  cells_changed: number;
  replacements: number;
  skipped_serialized_objects: number;
  skipped_invalid_serialized: number;
  next_after: string | number | null;
  dry_run: boolean;
}

export function registerSearchReplaceTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('db_search_replace', {
    description: 'Recherche/remplace une chaîne dans les colonnes texte d\'une table (gère les valeurs PHP sérialisées, y '
      + 'compris la double sérialisation WordPress ; les cellules contenant un objet sérialisé ou une sérialisation invalide '
      + 'sont ignorées et comptées, jamais écrites partiellement). Avance par lots : relancer l\'appel avec after = next_after '
      + 'de la réponse précédente jusqu\'à ce que next_after soit null. dry_run (défaut true) : aperçu sans écrire. Écriture '
      + 'réelle : exige allowWrite, confirm = nom de l\'environnement, et un backup_ref de moins de 30 min sur la table.',
    inputSchema: {
      env: envArg,
      table: z.string().regex(/^[A-Za-z0-9_]+$/),
      search: z.string().min(1),
      replace: z.string(),
      columns: z.array(z.string().regex(/^[A-Za-z0-9_]+$/)).optional()
        .describe('Colonnes candidates ; par défaut toutes les colonnes texte (hors clé primaire)'),
      after: z.union([z.string(), z.number(), z.null()]).optional()
        .describe('Curseur de pagination : next_after du lot précédent'),
      limit: z.number().int().min(1).max(500).optional().describe('Taille du lot (défaut 200, max 500)'),
      dry_run: z.boolean().default(true),
      confirm: z.string().describe('Doit être égal au nom de l\'environnement, requis si dry_run = false').optional(),
      backup_ref: z.string().describe('backup_ref de db_backup_table, < 30 min, requis si dry_run = false').optional(),
    },
  }, ({ env, table, search, replace, columns, after, limit, dry_run, confirm, backup_ref }) =>
    runTool(ctx, 'db_search_replace', env, {}, async (e) => {
      if (!dry_run) {
        if (!e.allowWrite) {
          throw new Error(`écriture SQL désactivée pour l'environnement « ${e.name} » (allowWrite)`);
        }
        if (confirm !== e.name) {
          throw new Error(`confirm doit être égal au nom de l'environnement (« ${e.name} »)`);
        }
        requireFreshBackup(ctx, e, table, backup_ref !== undefined ? [backup_ref] : []);
      }
      const payload: Record<string, unknown> = { table, search, replace, dry_run };
      if (columns !== undefined) payload.columns = columns;
      if (after !== undefined) payload.after = after;
      if (limit !== undefined) payload.limit = limit;
      if (!dry_run) payload.confirm = confirm;
      const res = await ctx.call<SearchReplaceResponse>(e, 'data.search_replace', payload);
      return { result: res, audit: { rows: res.rows_scanned, affected: res.rows_changed } };
    }));
}
