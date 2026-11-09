import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SqlResponse } from '../bridge/types.js';
import { envArg, runTool, type ToolContext } from './common.js';

export function registerSchemaTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('db_list_tables', {
    description: 'Liste les tables : moteur, lignes estimées, taille. Lecture seule.',
    inputSchema: { env: envArg, like: z.string().optional().describe('Filtre LIKE sur le nom de table, ex. wp_%') },
  }, ({ env, like }) => runTool(ctx, 'db_list_tables', env, {}, async (e) => {
    const res = await ctx.call<SqlResponse>(e, 'schema.tables', like === undefined ? {} : { like });
    return { result: res, audit: { rows: res.rows?.length } };
  }));

  server.registerTool('db_describe', {
    description: 'Colonnes, index et SHOW CREATE TABLE d\'une table. Lecture seule.',
    inputSchema: { env: envArg, table: z.string().regex(/^[A-Za-z0-9_$]+$/, 'nom de table simple attendu') },
  }, ({ env, table }) => runTool(ctx, 'db_describe', env, {}, async (e) => ({
    result: await ctx.call<SqlResponse>(e, 'schema.describe', { table }),
  })));
}
