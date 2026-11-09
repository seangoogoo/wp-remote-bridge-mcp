// Outils de confort phase 6 (wp_option_get, wp_option_set) : actions `option.get`/`option.set` du pont
// testées contre `php -S` + MariaDB locale (bridge-harness, table `wp_options`), et refus côté client
// (allowWrite, confirm, backup_ref) testés via un `ctx.call` simulé (pas de réseau, pas de pont PHP).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BridgeAction } from '../src/bridge/types.js';
import { parseConfig, type Config, type Env } from '../src/config.js';
import { createServer } from '../src/server.js';
import { recordBackup } from '../src/state.js';
import type { CallFn, ToolContext } from '../src/tools/common.js';
import { countQueriesWith, hasPhpAndDb, sql, startHarness, type Harness } from './helpers/bridge-harness.js';

const SECRET = 'ab'.repeat(32);

// ---------------------------------------------------------------------------------------------
// bridge.php : option.get / option.set, vrai PDO (table `wp_options`) + php -S
// ---------------------------------------------------------------------------------------------

describe.skipIf(!hasPhpAndDb())('bridge.php option.get / option.set', () => {
  let h: Harness;

  beforeAll(async () => {
    sql('DROP TABLE IF EXISTS wp_options');
    sql(`CREATE TABLE wp_options (
      option_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      option_name VARCHAR(191) NOT NULL DEFAULT '',
      option_value LONGTEXT NOT NULL,
      autoload VARCHAR(20) NOT NULL DEFAULT 'yes',
      PRIMARY KEY (option_id),
      UNIQUE KEY option_name (option_name)
    ) ENGINE=InnoDB`);
    sql("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_scalar', 'hello world', 'yes')");
    sql(`INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_array', 'a:1:{s:3:"foo";s:3:"bar";}', 'yes')`);
    sql(`INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_object', 'O:8:"stdClass":1:{s:1:"a";i:1;}', 'yes')`);
    sql("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_dry', 'before-dry', 'yes')");
    sql("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_commit', 'before-commit', 'yes')");
    sql(`INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_roundtrip', 'a:1:{s:3:"old";s:3:"val";}', 'yes')`);
    sql("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_confirm', 'confirm-fixture', 'yes')");
    sql("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_allow', 'allow-fixture', 'yes')");
    sql("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('wrb_huge', REPEAT('a', 2097153), 'yes')");

    h = await startHarness({ allowWrite: true, allowRun: false });
  });

  afterAll(async () => {
    await h.stop();
    sql('DROP TABLE IF EXISTS wp_options');
  });

  it('option.get: scalar, non sérialisé', async () => {
    const { json } = await h.call('bridge', 'option.get', { name: 'wrb_scalar' });
    expect(json?.ok).toBe(true);
    expect(json?.found).toBe(true);
    expect(json?.value).toBe('hello world');
    expect(json?.decoded).toBe(true);
    expect(json?.serialized).toBe(false);
    expect(json?.autoload).toBe('yes');
  });

  it('option.get: tableau sérialisé décodé en JSON', async () => {
    const { json } = await h.call('bridge', 'option.get', { name: 'wrb_array' });
    expect(json?.ok).toBe(true);
    expect(json?.found).toBe(true);
    expect(json?.value).toEqual({ foo: 'bar' });
    expect(json?.decoded).toBe(true);
    expect(json?.serialized).toBe(true);
  });

  it('option.get: sérialisé contenant un objet → decoded:false, valeur brute', async () => {
    const { json } = await h.call('bridge', 'option.get', { name: 'wrb_object' });
    expect(json?.ok).toBe(true);
    expect(json?.found).toBe(true);
    expect(json?.decoded).toBe(false);
    expect(json?.serialized).toBe(true);
    expect(json?.value).toBe('O:8:"stdClass":1:{s:1:"a";i:1;}');
  });

  it('option.get: option absente', async () => {
    const { json } = await h.call('bridge', 'option.get', { name: 'wrb_does_not_exist' });
    expect(json?.ok).toBe(true);
    expect(json?.found).toBe(false);
    expect(json?.value).toBeUndefined();
  });

  it('option.get: valeur > 2 Mo (I5) → truncated:true, sans value ni désérialisation', async () => {
    const { json } = await h.call('bridge', 'option.get', { name: 'wrb_huge' });
    expect(json?.ok).toBe(true);
    expect(json?.found).toBe(true);
    expect(json?.truncated).toBe(true);
    expect(json?.bytes).toBe(2097153);
    expect(json?.serialized).toBe(false);
    expect(json?.value).toBeUndefined();
    expect(json?.decoded).toBeUndefined();
  });

  it('option.set: dry_run n\'exécute aucune UPDATE (I5), calcule would_affect/op', async () => {
    const n = await countQueriesWith('UPDATE `wp_options`', async () => {
      const { json } = await h.call('bridge', 'option.set', { name: 'wrb_dry', value: 'should-not-persist', dry_run: true, confirm: 'test' });
      expect(json?.ok).toBe(true);
      expect(json?.dry_run).toBe(true);
      expect(json?.would_affect).toBe(1);
      expect(json?.op).toBe('update');
      expect(json?.affected).toBeUndefined();
    });
    expect(n).toBe(0);
    expect(sql("SELECT option_value FROM wp_options WHERE option_name = 'wrb_dry'").trim()).toBe('before-dry');
  });

  it('option.set: dry_run sur option absente avec create=true n\'exécute aucun INSERT, op=insert', async () => {
    const n = await countQueriesWith('INSERT INTO `wp_options`', async () => {
      const { json } = await h.call('bridge', 'option.set', { name: 'wrb_dry_insert', value: 'nope', create: true, dry_run: true, confirm: 'test' });
      expect(json?.ok).toBe(true);
      expect(json?.dry_run).toBe(true);
      expect(json?.would_affect).toBe(1);
      expect(json?.op).toBe('insert');
      expect(json?.affected).toBeUndefined();
    });
    expect(n).toBe(0);
    const { json: got } = await h.call('bridge', 'option.get', { name: 'wrb_dry_insert' });
    expect(got?.found).toBe(false);
  });

  it('option.set: écriture réelle et re-lecture cohérente', async () => {
    const { json } = await h.call('bridge', 'option.set', { name: 'wrb_commit', value: 'after-commit', dry_run: false, confirm: 'test' });
    expect(json?.ok).toBe(true);
    expect(json?.affected).toBe(1);
    expect(json?.dry_run).toBe(false);
    expect(sql("SELECT option_value FROM wp_options WHERE option_name = 'wrb_commit'").trim()).toBe('after-commit');
    const { json: got } = await h.call('bridge', 'option.get', { name: 'wrb_commit' });
    expect(got?.value).toBe('after-commit');
    expect(got?.decoded).toBe(true);
    expect(got?.serialized).toBe(false);
  });

  it('option.set: aller-retour sur une valeur sérialisée (tableau)', async () => {
    const { json } = await h.call('bridge', 'option.set', {
      name: 'wrb_roundtrip',
      value: { new: 'data', count: 3 },
      dry_run: false,
      confirm: 'test',
    });
    expect(json?.ok).toBe(true);
    expect(json?.previous_serialized).toBe(true);
    expect(sql("SELECT option_value FROM wp_options WHERE option_name = 'wrb_roundtrip'").trim())
      .toBe('a:2:{s:3:"new";s:4:"data";s:5:"count";i:3;}');
    const { json: got } = await h.call('bridge', 'option.get', { name: 'wrb_roundtrip' });
    expect(got?.decoded).toBe(true);
    expect(got?.serialized).toBe(true);
    expect(got?.value).toEqual({ new: 'data', count: 3 });
  });

  it('option.set: create=true crée l\'option (autoload=no) et la re-lecture correspond', async () => {
    const { json } = await h.call('bridge', 'option.set', { name: 'wrb_created', value: 'created-value', create: true, dry_run: false, confirm: 'test' });
    expect(json?.ok).toBe(true);
    expect(json?.affected).toBe(1);
    const { json: got } = await h.call('bridge', 'option.get', { name: 'wrb_created' });
    expect(got?.found).toBe(true);
    expect(got?.value).toBe('created-value');
    expect(got?.autoload).toBe('no');
  });

  // ---- Refus : preuve qu'aucune ligne n'est modifiée -----------------------------------------

  it('option.set: refusé si allowWrite est faux côté pont, aucune modification', async () => {
    const h2 = await startHarness({ allowWrite: false });
    try {
      const { status, json } = await h2.call('bridge', 'option.set', { name: 'wrb_allow', value: 'nope', dry_run: false, confirm: 'test' });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
      expect(sql("SELECT option_value FROM wp_options WHERE option_name = 'wrb_allow'").trim()).toBe('allow-fixture');
    } finally {
      await h2.stop();
    }
  });

  it('option.set: refusé avec un confirm incorrect, aucune modification', async () => {
    const { status, json } = await h.call('bridge', 'option.set', { name: 'wrb_confirm', value: 'nope', dry_run: false, confirm: 'wrong-env' });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(sql("SELECT option_value FROM wp_options WHERE option_name = 'wrb_confirm'").trim()).toBe('confirm-fixture');
  });

  it('option.set: refusé si l\'option est absente sans create, aucune modification', async () => {
    const { status, json } = await h.call('bridge', 'option.set', { name: 'wrb_missing', value: 'x', dry_run: false, confirm: 'test' });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(String(json?.error)).toMatch(/inconnue/);
    const { json: got } = await h.call('bridge', 'option.get', { name: 'wrb_missing' });
    expect(got?.found).toBe(false);
  });

  it('option.set: refusé si la valeur existante sérialisée contient un objet, aucune modification', async () => {
    const { status, json } = await h.call('bridge', 'option.set', { name: 'wrb_object', value: 'nope', dry_run: false, confirm: 'test' });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(sql("SELECT option_value FROM wp_options WHERE option_name = 'wrb_object'").trim()).toBe('O:8:"stdClass":1:{s:1:"a";i:1;}');
  });

});

// ---------------------------------------------------------------------------------------------
// wp_option_get / wp_option_set : câblage et refus côté client (ctx.call simulé, pas de réseau)
// ---------------------------------------------------------------------------------------------

type RecordedCall = { action: BridgeAction; payload: Record<string, unknown> };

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
      transport: { type: 'local', webRoot: '/tmp/open-opt/www', privateRoot: '/tmp/open-opt/private' },
      allowWrite: true,
      allowRun: true,
    },
    closed: {
      label: 'fermé',
      siteUrl: 'https://exemple.test',
      transport: { type: 'local', webRoot: '/tmp/closed-opt/www', privateRoot: '/tmp/closed-opt/private' },
      allowWrite: false,
      allowRun: false,
    },
  }, { WRB_SECRET_OPEN: SECRET, WRB_SECRET_CLOSED: SECRET, WRB_HOME: home });
}

describe('wp_option_get / wp_option_set (câblage et refus client)', () => {
  let home: string;
  let client: Client;
  let calls: RecordedCall[];
  let responses: Partial<Record<BridgeAction, unknown[]>>;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'wrb-options-'));
    calls = [];
    responses = {};
    const ctx: ToolContext = {
      config: envsConfig(home),
      call: fakeCallBridge(responses, calls),
      openFs: () => { throw new Error('openFs non simulé dans ces tests'); },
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

  it('wp_option_get transmet name et renvoie la réponse du pont', async () => {
    responses['option.get'] = [{ ok: true, action: 'option.get', found: true, value: 'x', decoded: true, serialized: false, autoload: 'yes', elapsed_ms: 1 }];
    const res = await call('wp_option_get', { env: 'open', name: 'blogname' });
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual([{ action: 'option.get', payload: { name: 'blogname' } }]);
  });

  it('wp_option_set refuse sans allowWrite, sans appel réseau', async () => {
    const res = await call('wp_option_set', { env: 'closed', name: 'blogname', value: 'x', confirm: 'closed', dry_run: false, backup_ref: 'z' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('wp_option_set refuse avec un confirm incorrect, sans appel réseau', async () => {
    const res = await call('wp_option_set', { env: 'open', name: 'blogname', value: 'x', confirm: 'nope', dry_run: false, backup_ref: 'z' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('wp_option_set refuse hors dry_run sans backup_ref, sans appel réseau', async () => {
    const res = await call('wp_option_set', { env: 'open', name: 'blogname', value: 'x', confirm: 'open', dry_run: false });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('wp_option_set refuse avec un backup_ref d\'une autre table, sans appel réseau', async () => {
    recordBackup(home, { ref: 'r1', env: 'open', table: 'posts', path: '/x.sql', rows: 1, created_at: new Date().toISOString() });
    const res = await call('wp_option_set', { env: 'open', name: 'blogname', value: 'x', confirm: 'open', dry_run: false, backup_ref: 'r1' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('wp_option_set refuse avec un backup_ref expiré (> 30 min), sans appel réseau', async () => {
    recordBackup(home, { ref: 'old', env: 'open', table: 'wp_options', path: '/x.sql', rows: 1, created_at: new Date(Date.now() - 31 * 60 * 1000).toISOString() });
    const res = await call('wp_option_set', { env: 'open', name: 'blogname', value: 'x', confirm: 'open', dry_run: false, backup_ref: 'old' });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('wp_option_set accepte dry_run=true (défaut) sans backup_ref', async () => {
    responses['option.set'] = [{ ok: true, action: 'option.set', affected: 1, dry_run: true, previous_serialized: false, elapsed_ms: 1 }];
    const res = await call('wp_option_set', { env: 'open', name: 'blogname', value: 'x', confirm: 'open' });
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual([{ action: 'option.set', payload: { name: 'blogname', value: 'x', create: false, confirm: 'open', dry_run: true } }]);
  });

  it('wp_option_set accepte avec un backup_ref frais sur <tablePrefix>options, dry_run=false', async () => {
    recordBackup(home, { ref: 'r2', env: 'open', table: 'wp_options', path: '/x.sql', rows: 1, created_at: new Date().toISOString() });
    responses['option.set'] = [{ ok: true, action: 'option.set', affected: 1, dry_run: false, previous_serialized: false, elapsed_ms: 1 }];
    const res = await call('wp_option_set', { env: 'open', name: 'blogname', value: 'x', confirm: 'open', dry_run: false, backup_ref: 'r2' });
    expect(res.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
  });
});
