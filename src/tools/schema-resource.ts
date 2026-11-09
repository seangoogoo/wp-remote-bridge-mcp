import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { appendAudit } from '../audit.js';
import type { Env } from '../config.js';
import type { SqlResponse } from '../bridge/types.js';
import { envArg, resolveEnv, runTool, type ToolContext } from './common.js';

/** Schéma mis en cache de l'environnement (plan §6, ressource `wrb://<env>/schema`). */
export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
  key: string;
}

export interface SchemaTable {
  name: string;
  engine: string | null;
  rows: number | null;
  columns: SchemaColumn[];
}

export interface SchemaCache {
  env: string;
  fetched_at: string;
  tables: SchemaTable[];
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function loadCachedSchema(home: string, env: string): SchemaCache | undefined {
  const path = join(home, 'schema-cache', `${env}.json`);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as SchemaCache;
  } catch {
    return undefined;
  }
}

/** Écriture atomique (`.tmp` puis `rename`), comme `src/state.ts`. */
function saveCachedSchema(home: string, env: string, data: SchemaCache): void {
  const dir = join(home, 'schema-cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${env}.json`);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

function isFresh(data: SchemaCache, now = Date.now()): boolean {
  const fetchedAt = Date.parse(data.fetched_at);
  return !Number.isNaN(fetchedAt) && now - fetchedAt < CACHE_TTL_MS;
}

/** Échappe `\`, `%` et `_` pour cibler une table précise via LIKE (sinon `_`/`%` agissent comme jokers). */
function escapeLikeExact(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Interroge le pont (`schema.tables` + `schema.columns`) et reconstruit le schéma complet.
 *  Si `schema.columns` est tronqué (> 2 Mo, `wrb_fetch_bytes_bounded`), ne jamais mettre en cache
 *  un schéma partiel : repagine table par table via `like`, ou échoue explicitement. */
async function fetchSchema(ctx: ToolContext, env: Env): Promise<SchemaCache> {
  const tablesRes = await ctx.call<SqlResponse>(env, 'schema.tables', {});
  const tableNames = (tablesRes.rows ?? []).map((row) => (row as [string, ...unknown[]])[0]);

  const columnsRes = await ctx.call<SqlResponse>(env, 'schema.columns', {});
  let columnRows: unknown[][] = columnsRes.rows ?? [];

  if (columnsRes.truncated) {
    columnRows = [];
    for (const name of tableNames) {
      const perTable = await ctx.call<SqlResponse>(env, 'schema.columns', { like: escapeLikeExact(name) });
      if (perTable.truncated) {
        throw new Error(
          `schéma trop volumineux : les colonnes de la table « ${name} » dépassent à elles seules la limite ` +
            `du pont (2 Mo) ; cache abandonné pour éviter un schéma partiel`,
        );
      }
      columnRows.push(...(perTable.rows ?? []));
    }
  }

  const columnsByTable = new Map<string, SchemaColumn[]>();
  for (const row of columnRows) {
    const [table, column, type, nullable, key] = row as [string, string, string, string, string | null];
    const list = columnsByTable.get(table) ?? [];
    list.push({ name: column, type, nullable: nullable === 'YES', key: key ?? '' });
    columnsByTable.set(table, list);
  }

  const tables: SchemaTable[] = (tablesRes.rows ?? []).map((row) => {
    const [name, engine, rowsCount] = row as [string, string | null, string | number | null];
    return {
      name,
      engine: engine ?? null,
      rows: rowsCount === null || rowsCount === undefined ? null : Number(rowsCount),
      columns: columnsByTable.get(name) ?? [],
    };
  });

  return { env: env.name, fetched_at: new Date().toISOString(), tables };
}

/** Schéma de `env` : cache réutilisé s'il a moins de 24 h, sinon rafraîchi et recaché. `force` ignore le cache. */
export async function getSchema(ctx: ToolContext, env: Env, opts: { force?: boolean } = {}): Promise<SchemaCache> {
  if (!opts.force) {
    const cached = loadCachedSchema(ctx.config.home, env.name);
    if (cached && isFresh(cached)) return cached;
  }
  const fresh = await fetchSchema(ctx, env);
  saveCachedSchema(ctx.config.home, env.name, fresh);
  return fresh;
}

export function registerSchemaResourceTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('db_schema_refresh', {
    description: 'Force le rafraîchissement du schéma en cache (ressource wrb://<env>/schema) et renvoie un résumé. Lecture seule.',
    inputSchema: { env: envArg },
  }, ({ env }) => runTool(ctx, 'db_schema_refresh', env, {}, async (e) => {
    const schema = await getSchema(ctx, e, { force: true });
    const columns = schema.tables.reduce((sum, t) => sum + t.columns.length, 0);
    return {
      result: { env: schema.env, fetched_at: schema.fetched_at, tables: schema.tables.length, columns },
      audit: { rows: schema.tables.length },
    };
  }));

  const template = new ResourceTemplate('wrb://{env}/schema', {
    list: async () => ({
      resources: [...ctx.config.envs.keys()].map((name) => ({
        uri: `wrb://${name}/schema`,
        name: `schema:${name}`,
        description: `Schéma (tables, colonnes) de l'environnement « ${name} », mis en cache 24 h.`,
        mimeType: 'application/json',
      })),
    }),
  });

  server.registerResource('db_schema', template, {
    title: 'Schéma de base de données',
    description: 'Schéma (tables, colonnes) en cache par environnement, rafraîchi au-delà de 24 h ou via db_schema_refresh.',
    mimeType: 'application/json',
  }, async (uri, variables) => {
    const envName = Array.isArray(variables.env) ? variables.env[0] : variables.env;
    const started = performance.now();
    try {
      const env = resolveEnv(ctx, envName ?? '');
      const schema = await getSchema(ctx, env);
      appendAudit(ctx.config.home, {
        env: env.name,
        tool: 'resource:schema',
        ok: true,
        elapsed_ms: Math.round(performance.now() - started),
        rows: schema.tables.length,
      });
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(schema, null, 2) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendAudit(ctx.config.home, {
        env: envName ?? '',
        tool: 'resource:schema',
        ok: false,
        elapsed_ms: Math.round(performance.now() - started),
        error: message,
      });
      throw err;
    }
  });
}
