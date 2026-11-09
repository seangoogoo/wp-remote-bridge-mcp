import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SqlResponse } from '../bridge/types.js';
import { recordBackup } from '../state.js';
import { envArg, runTool, type ToolContext } from './common.js';
import { MAX_ROWS } from './query.js';

interface ExportResponse extends SqlResponse {
  rows?: (string | null)[][];
  next_offset?: number | null;
  create?: string;
}

/** `20261106T153045Z` : horodatage UTC sans séparateurs, pour un nom de fichier et une référence stables. */
function utcTimestamp(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function quoteIdent(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/** Échappement façon `mysql_real_escape_string` des caractères qui casseraient une chaîne SQL. */
function sqlLiteral(value: string | null): string {
  if (value === null) return 'NULL';
  const escaped = value.replace(/[\0\n\r\x1a\\']/g, (ch) => {
    switch (ch) {
      case '\0': return '\\0';
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\x1a': return '\\Z';
      case '\\': return '\\\\';
      case '\'': return '\\\'';
      default: return ch;
    }
  });
  return `'${escaped}'`;
}

function buildInsert(table: string, columns: string[], row: (string | null)[]): string {
  const cols = columns.map(quoteIdent).join(', ');
  const vals = row.map(sqlLiteral).join(', ');
  return `INSERT INTO ${quoteIdent(table)} (${cols}) VALUES (${vals});`;
}

export function registerBackupTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('db_backup_table', {
    description: 'Export SQL paginé d\'une table (ou d\'une sélection where) vers une sauvegarde locale horodatée ; renvoie un backup_ref.',
    inputSchema: { env: envArg, table: z.string().regex(/^[A-Za-z0-9_$]+$/), where: z.string().optional() },
  }, ({ env, table, where }) => runTool(ctx, 'db_backup_table', env, {}, async (e) => {
    const timestamp = utcTimestamp();
    const lines = [`-- wp-remote-bridge : sauvegarde de ${table} (${e.name}), ${new Date().toISOString()}`];
    let columns: string[] = [];
    let rowsWritten = 0;
    let offset = 0;
    for (;;) {
      const payload: Record<string, unknown> = { table, offset, limit: MAX_ROWS };
      if (where !== undefined) payload.where = where;
      const res = await ctx.call<ExportResponse>(e, 'export.table', payload);
      if (offset === 0 && res.create) {
        lines.push('', res.create.trimEnd().endsWith(';') ? res.create.trimEnd() : `${res.create.trimEnd()};`, '');
      }
      columns = res.columns ?? columns;
      for (const row of res.rows ?? []) {
        lines.push(buildInsert(table, columns, row));
        rowsWritten += 1;
      }
      if (res.next_offset === null || res.next_offset === undefined) break;
      offset = res.next_offset;
    }
    const dir = join(ctx.config.home, 'backups', e.name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${table}-${timestamp}.sql`);
    writeFileSync(path, lines.join('\n') + '\n', { mode: 0o600 });
    const ref = `${e.name}:${table}:${timestamp}`;
    recordBackup(ctx.config.home, { ref, env: e.name, table, path, rows: rowsWritten, created_at: new Date().toISOString() });
    return { result: { backup_ref: ref, path, rows: rowsWritten }, audit: { rows: rowsWritten } };
  }));
}
