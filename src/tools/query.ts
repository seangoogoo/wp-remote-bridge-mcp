import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SqlResponse } from '../bridge/types.js';
import { envArg, runTool, type ToolContext } from './common.js';

export const MAX_ROWS = 1000;

const sqlArg = z.string().min(1).describe('Une seule instruction SQL, sans « ; » final');
const paramsArg = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional()
  .describe('Paramètres positionnels des « ? »');

export function registerQueryTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('db_query', {
    description: 'Requête en lecture (SELECT, SHOW, DESCRIBE, EXPLAIN) exécutée par le pont dans une transaction READ ONLY. '
      + `Au plus ${MAX_ROWS} lignes et 2 Mo (truncated: true au-delà). La classification fait foi côté pont.`,
    inputSchema: { env: envArg, sql: sqlArg, params: paramsArg, limit: z.number().int().min(1).max(MAX_ROWS).optional() },
  }, ({ env, sql, params, limit }) => runTool(ctx, 'db_query', env, { sql }, async (e) => {
    const res = await ctx.call<SqlResponse>(e, 'query.read', { sql, params: params ?? [], limit: limit ?? MAX_ROWS });
    return { result: res, audit: { rows: res.rows?.length } };
  }));

  server.registerTool('db_explain', {
    description: 'EXPLAIN FORMAT=JSON d\'une requête, sans l\'exécuter. À utiliser avant une requête potentiellement lourde.',
    inputSchema: { env: envArg, sql: sqlArg },
  }, ({ env, sql }) => runTool(ctx, 'db_explain', env, { sql }, async (e) => ({
    result: await ctx.call<SqlResponse>(e, 'query.explain', { sql }),
  })));
}
