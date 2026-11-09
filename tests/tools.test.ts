// Outils phase 2 (db_execute, db_backup_table, wp_run) : exercés via un vrai client MCP relié au
// serveur par un transport en mémoire, avec un ctx.call simulé (pas de réseau, pas de pont PHP).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeAction } from '../src/bridge/types.js';
import { parseConfig, type Config, type Env } from '../src/config.js';
import { createServer } from '../src/server.js';
import { recordBackup, recordScript } from '../src/state.js';
import type { CallFn, ToolContext } from '../src/tools/common.js';

const SECRET = 'ab'.repeat(32);

type RecordedCall = { action: BridgeAction; payload: Record<string, unknown> };

/** Remplace ctx.call : ne touche jamais le réseau, sert des réponses posées par le test. */
function fakeCallBridge(responses: Partial<Record<BridgeAction, unknown[]>>, calls: RecordedCall[]): CallFn {
  return (async <T extends { ok: boolean; error?: string }>(
    _env: Env,
    action: BridgeAction,
    payload: Record<string, unknown> = {},
  ): Promise<T> => {
    calls.push({ action, payload });
    const next = responses[action]?.shift();
    if (next === undefined) throw new Error(`pas de réponse simulée pour ${action}`);
    return next as T;
  }) as CallFn;
}

function envsConfig(home: string): Config {
  return parseConfig({
    open: {
      label: 'ouvert',
      siteUrl: 'https://exemple.test',
      transport: { type: 'local', webRoot: '/tmp/open/www', privateRoot: '/tmp/open/private' },
      allowWrite: true,
      allowRun: true,
    },
    closed: {
      label: 'fermé',
      siteUrl: 'https://exemple.test',
      transport: { type: 'local', webRoot: '/tmp/closed/www', privateRoot: '/tmp/closed/private' },
      allowWrite: false,
      allowRun: false,
    },
  }, { WRB_SECRET_OPEN: SECRET, WRB_SECRET_CLOSED: SECRET, WRB_HOME: home });
}

let home: string;
let client: Client;
let calls: RecordedCall[];
let responses: Partial<Record<BridgeAction, unknown[]>>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'wrb-tools-'));
  calls = [];
  responses = {};
  const ctx: ToolContext = {
    config: envsConfig(home),
    call: fakeCallBridge(responses, calls),
    openFs: () => { throw new Error('openFs non simulé dans ces tests (outils phase 2)'); },
  };
  const server = createServer(ctx);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
}

function text(res: CallToolResult): string {
  const block = res.content[0];
  return block && block.type === 'text' ? block.text : '';
}

const FRESH = () => new Date().toISOString();

describe('db_execute', () => {
  it('refuse sans allowWrite, sans appel réseau', async () => {
    const res = await call('db_execute', { env: 'closed', sql: 'UPDATE t SET a=1', confirm: 'closed', backup_ref: 'x' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('refuse avec un confirm incorrect, sans appel réseau', async () => {
    const res = await call('db_execute', { env: 'open', sql: 'UPDATE t SET a=1', confirm: 'nope', backup_ref: 'x' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('refuse sans backup_ref correspondant, sans appel réseau', async () => {
    const res = await call('db_execute', { env: 'open', sql: 'UPDATE t SET a=1', confirm: 'open', backup_ref: 'inconnu' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('refuse avec un backup_ref expiré (> 30 min), sans appel réseau', async () => {
    recordBackup(home, { ref: 'old', env: 'open', table: 't', path: '/x.sql', rows: 1, created_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() });
    const res = await call('db_execute', { env: 'open', sql: 'UPDATE t SET a=1', confirm: 'open', backup_ref: 'old' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('refuse avec un backup_ref d\'une autre table, sans appel réseau', async () => {
    recordBackup(home, { ref: 'other', env: 'open', table: 'autre_table', path: '/x.sql', rows: 1, created_at: FRESH() });
    const res = await call('db_execute', { env: 'open', sql: 'UPDATE t SET a=1', confirm: 'open', backup_ref: 'other' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('accepté : envoie dry_run=true par défaut au pont', async () => {
    recordBackup(home, { ref: 'r1', env: 'open', table: 't', path: '/x.sql', rows: 1, created_at: FRESH() });
    responses['query.write'] = [{ ok: true, action: 'query.write', affected: 1, dry_run: true, elapsed_ms: 2 }];
    const res = await call('db_execute', { env: 'open', sql: 'UPDATE t SET a=1 WHERE id=1', confirm: 'open', backup_ref: 'r1' });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ action: 'query.write', payload: { sql: 'UPDATE t SET a=1 WHERE id=1', params: [], dry_run: true, confirm: 'open' } });
  });

  it('accepte \`db\`.\`table\` et les backticks pour extraire la table visée', async () => {
    recordBackup(home, { ref: 'r2', env: 'open', table: 'orders', path: '/x.sql', rows: 1, created_at: FRESH() });
    responses['query.write'] = [{ ok: true, action: 'query.write', affected: 0, dry_run: true, elapsed_ms: 1 }];
    const res = await call('db_execute', { env: 'open', sql: 'DELETE FROM `shop`.`orders` WHERE id=1', confirm: 'open', backup_ref: 'r2' });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
  });
});

describe('db_backup_table', () => {
  it('écrit des INSERT correctement échappés (guillemets, antislash, NULL, retours à la ligne)', async () => {
    responses['export.table'] = [{
      ok: true,
      action: 'export.table',
      columns: ['id', 'name'],
      rows: [['1', "O'Brien"], ['2', null], ['3', 'line1\nline2\\end']],
      next_offset: null,
      create: 'CREATE TABLE `t` (`id` int, `name` text)',
      elapsed_ms: 1,
    }];
    const res = await call('db_backup_table', { env: 'open', table: 't' });
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(text(res)) as { backup_ref: string; path: string; rows: number };
    expect(parsed.rows).toBe(3);
    expect(parsed.backup_ref).toMatch(/^open:t:\d{8}T\d{6}Z$/);

    const content = readFileSync(parsed.path, 'utf8');
    expect(content).toContain('CREATE TABLE `t` (`id` int, `name` text);');
    expect(content).toContain("INSERT INTO `t` (`id`, `name`) VALUES ('1', 'O\\'Brien');");
    expect(content).toContain('INSERT INTO `t` (`id`, `name`) VALUES (\'2\', NULL);');
    expect(content).toContain("INSERT INTO `t` (`id`, `name`) VALUES ('3', 'line1\\nline2\\\\end');");
  });

  it('page export.table jusqu\'à next_offset null', async () => {
    responses['export.table'] = [
      { ok: true, action: 'export.table', columns: ['id'], rows: [['1']], next_offset: 1, create: 'CREATE TABLE `t` (`id` int)', elapsed_ms: 1 },
      { ok: true, action: 'export.table', columns: ['id'], rows: [['2']], next_offset: null, elapsed_ms: 1 },
    ];
    const res = await call('db_backup_table', { env: 'open', table: 't' });
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(text(res)) as { rows: number };
    expect(parsed.rows).toBe(2);
    expect(calls.filter((c) => c.action === 'export.table')).toHaveLength(2);
  });
});

describe('wp_run', () => {
  it('refuse sans allowRun, sans appel réseau', async () => {
    const res = await call('wp_run', { env: 'closed', script: 's.php', args: [], confirm: 'closed' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('refuse pour un script inconnu (non téléversé), sans appel réseau', async () => {
    const res = await call('wp_run', { env: 'open', script: 'inconnu.php', args: [], confirm: 'open' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('envoie le sha256 enregistré par wp_script_upload', async () => {
    recordScript(home, 'open', 's.php', { sha256: 'deadbeef'.repeat(8), uploaded_at: FRESH() });
    responses['wp.run'] = [{ ok: true, action: 'wp.run', output: ['ok'], status: 'success', elapsed_ms: 1 }];
    const res = await call('wp_run', { env: 'open', script: 's.php', args: ['a'], confirm: 'open' });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload.sha256).toBe('deadbeef'.repeat(8));
    expect(calls[0]?.payload.args).toEqual(['a']);
  });

  it('status error => isError', async () => {
    recordScript(home, 'open', 's.php', { sha256: 'deadbeef'.repeat(8), uploaded_at: FRESH() });
    responses['wp.run'] = [{ ok: true, action: 'wp.run', output: ['oups'], status: 'error', elapsed_ms: 1 }];
    const res = await call('wp_run', { env: 'open', script: 's.php', args: [], confirm: 'open' });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('oups');
  });
});

describe('db_schema_refresh et la ressource wrb://<env>/schema', () => {
  function tablesResponse() {
    return {
      ok: true,
      action: 'schema.tables',
      columns: ['name', 'engine', 'rows', 'data_bytes', 'index_bytes'],
      rows: [['t', 'InnoDB', '3', '16384', '0']],
      truncated: false,
      elapsed_ms: 1,
    };
  }
  function columnsResponse() {
    return {
      ok: true,
      action: 'schema.columns',
      columns: ['table', 'column', 'type', 'nullable', 'key'],
      rows: [
        ['t', 'id', 'int(11)', 'NO', 'PRI'],
        ['t', 'label', 'varchar(100)', 'NO', ''],
      ],
      truncated: false,
      elapsed_ms: 1,
    };
  }
  function resourceText(res: { contents: { text?: string }[] }): string {
    return res.contents[0]?.text ?? '';
  }

  it('construit le schéma depuis le pont puis le sert en cache (pas de second appel réseau)', async () => {
    responses['schema.tables'] = [tablesResponse()];
    responses['schema.columns'] = [columnsResponse()];

    const first = await client.readResource({ uri: 'wrb://open/schema' });
    const firstBody = JSON.parse(resourceText(first)) as {
      env: string;
      fetched_at: string;
      tables: { name: string; engine: string | null; rows: number | null; columns: unknown[] }[];
    };
    expect(firstBody.env).toBe('open');
    expect(firstBody.tables).toEqual([
      {
        name: 't',
        engine: 'InnoDB',
        rows: 3,
        columns: [
          { name: 'id', type: 'int(11)', nullable: false, key: 'PRI' },
          { name: 'label', type: 'varchar(100)', nullable: false, key: '' },
        ],
      },
    ]);
    expect(calls).toHaveLength(2);

    const second = await client.readResource({ uri: 'wrb://open/schema' });
    const secondBody = JSON.parse(resourceText(second)) as { fetched_at: string };
    expect(secondBody.fetched_at).toBe(firstBody.fetched_at);
    expect(calls).toHaveLength(2);
  });

  it('rafraîchit un cache périmé (> 24 h)', async () => {
    const cacheDir = join(home, 'schema-cache');
    mkdirSync(cacheDir, { recursive: true });
    const stale = { env: 'open', fetched_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), tables: [] };
    writeFileSync(join(cacheDir, 'open.json'), JSON.stringify(stale));

    responses['schema.tables'] = [tablesResponse()];
    responses['schema.columns'] = [columnsResponse()];

    const res = await client.readResource({ uri: 'wrb://open/schema' });
    const body = JSON.parse(resourceText(res)) as { fetched_at: string; tables: unknown[] };
    expect(body.fetched_at).not.toBe(stale.fetched_at);
    expect(body.tables).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('db_schema_refresh force un nouveau calcul même avec un cache frais', async () => {
    const cacheDir = join(home, 'schema-cache');
    mkdirSync(cacheDir, { recursive: true });
    const fresh = { env: 'open', fetched_at: FRESH(), tables: [{ name: 'old', engine: 'InnoDB', rows: 0, columns: [] }] };
    writeFileSync(join(cacheDir, 'open.json'), JSON.stringify(fresh));

    responses['schema.tables'] = [tablesResponse()];
    responses['schema.columns'] = [columnsResponse()];

    const res = await call('db_schema_refresh', { env: 'open' });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(text(res)) as { env: string; tables: number; columns: number; fetched_at: string };
    expect(body).toMatchObject({ env: 'open', tables: 1, columns: 2 });
    expect(calls).toHaveLength(2);
  });

  it('la liste de ressources énumère les environnements configurés', async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri).sort();
    expect(uris).toEqual(['wrb://closed/schema', 'wrb://open/schema']);
  });

  it('schema.columns tronqué : repagine table par table (jamais de cache partiel), échappe `_`/`%` du LIKE', async () => {
    responses['schema.tables'] = [{
      ok: true,
      action: 'schema.tables',
      columns: ['name', 'engine', 'rows', 'data_bytes', 'index_bytes'],
      rows: [
        ['wp_options', 'InnoDB', '1', '16384', '0'],
        ['t2', 'InnoDB', '1', '16384', '0'],
      ],
      truncated: false,
      elapsed_ms: 1,
    }];
    responses['schema.columns'] = [
      // réponse globale tronquée (> 2 Mo) : 't2' n'a pas ses colonnes
      {
        ok: true,
        action: 'schema.columns',
        columns: ['table', 'column', 'type', 'nullable', 'key'],
        rows: [['wp_options', 'option_id', 'bigint(20)', 'NO', 'PRI']],
        truncated: true,
        elapsed_ms: 1,
      },
      // repagination par table
      {
        ok: true,
        action: 'schema.columns',
        columns: ['table', 'column', 'type', 'nullable', 'key'],
        rows: [['wp_options', 'option_id', 'bigint(20)', 'NO', 'PRI']],
        truncated: false,
        elapsed_ms: 1,
      },
      {
        ok: true,
        action: 'schema.columns',
        columns: ['table', 'column', 'type', 'nullable', 'key'],
        rows: [['t2', 'id', 'int(11)', 'NO', 'PRI']],
        truncated: false,
        elapsed_ms: 1,
      },
    ];

    const res = await client.readResource({ uri: 'wrb://open/schema' });
    const body = JSON.parse(resourceText(res)) as { tables: { name: string; columns: unknown[] }[] };
    expect(body.tables.find((t) => t.name === 'wp_options')?.columns).toHaveLength(1);
    expect(body.tables.find((t) => t.name === 't2')?.columns).toHaveLength(1);

    // 1 appel schema.tables + 1 appel global tronqué + 2 appels de repagination par table
    expect(calls).toHaveLength(4);
    expect(calls[2]).toMatchObject({ action: 'schema.columns', payload: { like: 'wp\\_options' } });
    expect(calls[3]).toMatchObject({ action: 'schema.columns', payload: { like: 't2' } });
  });

  it('schema.columns reste tronqué même par table : échoue clairement, aucun cache écrit', async () => {
    responses['schema.tables'] = [tablesResponse()];
    responses['schema.columns'] = [
      {
        ok: true,
        action: 'schema.columns',
        columns: ['table', 'column', 'type', 'nullable', 'key'],
        rows: [],
        truncated: true,
        elapsed_ms: 1,
      },
      {
        ok: true,
        action: 'schema.columns',
        columns: ['table', 'column', 'type', 'nullable', 'key'],
        rows: [],
        truncated: true,
        elapsed_ms: 1,
      },
    ];

    await expect(client.readResource({ uri: 'wrb://open/schema' })).rejects.toThrow(/volumineux|tronqu/);
    expect(existsSync(join(home, 'schema-cache', 'open.json'))).toBe(false);
  });

  it('audite la lecture de la ressource schéma côté client (I9)', async () => {
    responses['schema.tables'] = [tablesResponse()];
    responses['schema.columns'] = [columnsResponse()];

    await client.readResource({ uri: 'wrb://open/schema' });

    const lines = readFileSync(join(home, 'audit.jsonl'), 'utf8').trim().split('\n');
    const entry = JSON.parse(lines[lines.length - 1]) as { tool: string; env: string; ok: boolean };
    expect(entry).toMatchObject({ tool: 'resource:schema', env: 'open', ok: true });
  });
});
