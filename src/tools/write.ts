import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SqlResponse } from '../bridge/types.js';
import { envArg, requireFreshBackup, runTool, type ToolContext } from './common.js';

/** `INSERT INTO t`, `REPLACE INTO \`t\``, `UPDATE db.t`, `DELETE FROM t` : table simple, avec ou sans backticks/préfixe de base. */
const WRITE_TABLE_RE = /^\s*(?:INSERT\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+((?:`[^`]+`|[A-Za-z0-9_$]+)(?:\.(?:`[^`]+`|[A-Za-z0-9_$]+))?)/i;

/**
 * Extraction cosmétique côté client (I3 : seule la classification du pont fait foi) : juste assez pour
 * savoir quelle(s) table(s) exigent un backup_ref récent. `null` si l'instruction n'est pas reconnue.
 */
export function extractWriteTable(sql: string): string | null {
  const match = WRITE_TABLE_RE.exec(sql);
  if (!match) return null;
  const segments = match[1]!.split('.').map((s) => s.replace(/^`|`$/g, ''));
  return segments[segments.length - 1] ?? null;
}

export function registerWriteTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('db_execute', {
    description: 'Écriture (INSERT, UPDATE, DELETE, REPLACE). Exige allowWrite, confirm = nom de '
      + 'l\'environnement et un backup_ref de moins de 30 min sur chaque table touchée. dry_run (défaut) : exécution puis ROLLBACK.',
    inputSchema: {
      env: envArg,
      sql: z.string().min(1),
      params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      confirm: z.string().describe('Doit être égal au nom de l\'environnement'),
      backup_ref: z.union([z.string(), z.array(z.string()).min(1)]).describe('backup_ref (ou liste) de db_backup_table, < 30 min'),
      dry_run: z.boolean().default(true),
    },
  }, ({ env, sql, params, confirm, backup_ref, dry_run }) => runTool(ctx, 'db_execute', env, { sql }, async (e) => {
    if (!e.allowWrite) {
      throw new Error(`écriture SQL désactivée pour l'environnement « ${e.name} » (allowWrite)`);
    }
    if (confirm !== e.name) {
      throw new Error(`confirm doit être égal au nom de l'environnement (« ${e.name} »)`);
    }
    const table = extractWriteTable(sql);
    if (!table) {
      throw new Error('impossible de déterminer la table visée ; db_execute se limite à une seule table en INSERT/UPDATE/DELETE/REPLACE');
    }
    const refs = Array.isArray(backup_ref) ? backup_ref : [backup_ref];
    requireFreshBackup(ctx, e, table, refs);
    const res = await ctx.call<SqlResponse>(e, 'query.write', { sql, params: params ?? [], dry_run, confirm });
    return { result: res, audit: { affected: res.affected } };
  }));
}
