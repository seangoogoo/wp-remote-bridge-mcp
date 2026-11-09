// Acceptation phase 3 (plan §7) : cycle de vie complet du pont, en transport local, de bout en bout,
// par de vrais outils MCP (client en mémoire, vrai callBridge, vrai `php -S`, vraie base MariaDB locale).
import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bridgeUrl, encodeBody, sign } from '../src/bridge/client.js';
import type { BridgeAction } from '../src/bridge/types.js';
import { parseConfig, type Config } from '../src/config.js';
import { createServer } from '../src/server.js';
import { getBridge } from '../src/state.js';
import { createToolContext } from '../src/tools/common.js';
import { freePort, hasPhpAndDb, TEST_DB } from './helpers/bridge-harness.js';

/** Tous les fichiers (récursif, chemins complets) sous `dir`. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/** Appel signé direct au pont, sans passer par le client TS (contourne les gardes côté client). */
async function rawBridgeCall(url: string, secret: string, action: BridgeAction, payload: Record<string, unknown>) {
  const body = encodeBody(action, payload);
  const ts = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(16).toString('hex');
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-WRB-Ts': String(ts),
      'X-WRB-Nonce': nonce,
      'X-WRB-Sig': sign(secret, ts, nonce, body),
    },
    body,
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
}

function text(res: CallToolResult): string {
  const block = res.content[0];
  return block && block.type === 'text' ? block.text : '';
}

describe.skipIf(!hasPhpAndDb())('phase 3 lifecycle (local transport, real bridge, real DB)', () => {
  let root: string;
  let php: ChildProcess;
  let siteUrl: string;
  let wwwDir: string;
  let client: Client;
  let config: Config;
  const SECRET_TEST = randomBytes(32).toString('hex');
  const SECRET_CLOSED = randomBytes(32).toString('hex');

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'wrb-lifecycle-'));
    wwwDir = join(root, 'www');
    mkdirSync(wwwDir, { recursive: true });
    writeFileSync(join(wwwDir, 'wp-load.php'), readFileSync(new URL('./fixtures/wp/wp-load.php', import.meta.url)));
    // Fichier de secrets du site (mode include), hors racine web.
    writeFileSync(join(root, 'site-secrets.php'), `<?php
putenv('WRB_TEST_DB_NAME=${TEST_DB.name}');
putenv('WRB_TEST_DB_USER=${TEST_DB.user}');
putenv('WRB_TEST_DB_PASSWORD=${TEST_DB.password}');
putenv('WRB_TEST_DB_HOST=${TEST_DB.host}');
`);

    const port = await freePort();
    siteUrl = `http://127.0.0.1:${port}`;
    php = spawn('php', ['-d', 'display_errors=0', '-S', `127.0.0.1:${port}`, '-t', wwwDir], { stdio: 'ignore' });
    // Attente réelle du démarrage de `php -S` (processus externe, pas de signal déterministe disponible) :
    // même motif que tests/helpers/bridge-harness.ts.
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(`${siteUrl}/`);
        break;
      } catch {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 50);
        await promise;
      }
    }

    const dbCredentials = {
      mode: 'include' as const,
      includePath: '../site-secrets.php',
      constants: { name: 'WRB_TEST_DB_NAME', user: 'WRB_TEST_DB_USER', password: 'WRB_TEST_DB_PASSWORD', host: 'WRB_TEST_DB_HOST' },
    };
    config = parseConfig({
      test: {
        label: 'test',
        siteUrl,
        transport: { type: 'local', webRoot: wwwDir, privateRoot: join(root, 'private-test') },
        dbCredentials,
        serverSecret: { mode: 'file' },
        allowWrite: false,
        allowRun: true,
      },
      'closed-run': {
        label: 'closed-run',
        siteUrl,
        transport: { type: 'local', webRoot: wwwDir, privateRoot: join(root, 'private-closed-run') },
        dbCredentials,
        serverSecret: { mode: 'file' },
        allowWrite: false,
        allowRun: false,
      },
    }, { WRB_SECRET_TEST: SECRET_TEST, WRB_SECRET_CLOSED_RUN: SECRET_CLOSED, WRB_HOME: join(root, 'home') });

    const ctx = createToolContext(config);
    const server = createServer(ctx);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'lifecycle-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    const { promise, resolve } = Promise.withResolvers<void>();
    php.once('exit', () => resolve());
    php.kill();
    await promise;
    rmSync(root, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  }

  it('completes deploy → status (disabled) → enable → db_query → wp_script_upload + wp_run → disable (404) → remove (404, files gone)', async () => {
    // --- bridge_deploy ---------------------------------------------------------------------
    const deployRes = await call('bridge_deploy', { env: 'test' });
    expect(deployRes.isError).toBeFalsy();
    const deployed = JSON.parse(text(deployRes)) as { dir: string; deployed_at: string; policy: { allowWrite: boolean; allowRun: boolean } };
    expect(deployed.policy).toEqual({ allowWrite: false, allowRun: true });

    const bridgeDirAbs = join(wwwDir, deployed.dir);
    expect(existsSync(join(bridgeDirAbs, 'bridge.php'))).toBe(true);
    expect(existsSync(join(bridgeDirAbs, 'run.php'))).toBe(true);
    expect(existsSync(join(bridgeDirAbs, '.htaccess'))).toBe(true);

    // Jamais de .tmp lisible dans la racine web, avant ni après le dépôt.
    expect(listFiles(wwwDir).some((f) => f.endsWith('.tmp'))).toBe(false);

    const privateDirTest = join(root, 'private-test', 'wrb');
    expect(existsSync(join(privateDirTest, 'scripts'))).toBe(true);
    expect(existsSync(join(privateDirTest, 'logs'))).toBe(true);
    expect(existsSync(join(privateDirTest, 'nonces'))).toBe(true);
    const secretPath = join(privateDirTest, 'secret');
    expect(readFileSync(secretPath, 'utf8').trim()).toBe(SECRET_TEST);
    expect(statSync(secretPath).mode & 0o777).toBe(0o640);

    // --- bridge_status (désactivé juste après le dépôt) -------------------------------------
    const status1 = JSON.parse(text(await call('bridge_status', { env: 'test' }))) as { deployed: boolean; reachable: boolean };
    expect(status1).toMatchObject({ deployed: true, reachable: false });

    // --- bridge_enable -----------------------------------------------------------------------
    const enableRes = await call('bridge_enable', { env: 'test', minutes: 5 });
    expect(enableRes.isError).toBeFalsy();
    const enabled = JSON.parse(text(enableRes)) as { enabled_until: string };
    expect(Date.parse(enabled.enabled_until)).toBeGreaterThan(Date.now());

    // --- db_query ------------------------------------------------------------------------
    const queryRes = await call('db_query', { env: 'test', sql: 'SELECT 1 AS n' });
    expect(queryRes.isError).toBeFalsy();
    const queried = JSON.parse(text(queryRes)) as { rows: unknown[][] };
    expect(Number(queried.rows[0]?.[0])).toBe(1);

    // --- wp_script_upload + wp_run -----------------------------------------------------------
    const scriptPath = join(root, 'local-scripts', 'hello.php');
    mkdirSync(join(root, 'local-scripts'), { recursive: true });
    writeFileSync(scriptPath, "<?php\nWP_CLI::log('hello ' . ($args[0] ?? ''));\n");

    const uploadRes = await call('wp_script_upload', { env: 'test', localPath: scriptPath });
    expect(uploadRes.isError).toBeFalsy();
    const uploaded = JSON.parse(text(uploadRes)) as { script: string; sha256: string };
    expect(uploaded.script).toBe('hello.php');
    expect(uploaded.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(privateDirTest, 'scripts', 'hello.php'))).toBe(true);

    const runRes = await call('wp_run', { env: 'test', script: 'hello.php', args: ['world'], confirm: 'test' });
    expect(runRes.isError).toBeFalsy();
    const ran = JSON.parse(text(runRes)) as { output: string[]; status: string };
    expect(ran).toMatchObject({ status: 'success', output: ['hello world'] });

    // --- bridge_disable (404 ensuite) ---------------------------------------------------------
    const disableRes = await call('bridge_disable', { env: 'test' });
    expect(disableRes.isError).toBeFalsy();
    expect(existsSync(join(privateDirTest, 'enabled-until'))).toBe(false);

    const queryAfterDisable = await call('db_query', { env: 'test', sql: 'SELECT 1' });
    expect(queryAfterDisable.isError).toBe(true);

    const statusAfterDisable = JSON.parse(text(await call('bridge_status', { env: 'test' }))) as { reachable: boolean };
    expect(statusAfterDisable.reachable).toBe(false);

    // --- bridge_remove (404, fichiers disparus) ------------------------------------------------
    const removedBridgeUrl = bridgeUrl(siteUrl, deployed.dir, 'bridge');
    const removeRes = await call('bridge_remove', { env: 'test' });
    expect(removeRes.isError).toBeFalsy();
    const removed = JSON.parse(text(removeRes)) as { removed: boolean; dir: string };
    expect(removed).toMatchObject({ removed: true, dir: deployed.dir });

    expect(existsSync(bridgeDirAbs)).toBe(false);
    const rawAfterRemove = await fetch(removedBridgeUrl, { method: 'POST' });
    expect(rawAfterRemove.status).toBe(404);

    // wrb/ (journaux, secret, scripts) reste hors racine web après le retrait.
    expect(existsSync(privateDirTest)).toBe(true);

    const statusAfterRemove = JSON.parse(text(await call('bridge_status', { env: 'test' }))) as { deployed: boolean };
    expect(statusAfterRemove.deployed).toBe(false);
  });

  it('refuses wp.run when allowRun is false, even calling the bridge directly (client-side check bypassed)', async () => {
    const deployRes = await call('bridge_deploy', { env: 'closed-run' });
    expect(deployRes.isError).toBeFalsy();
    const enableRes = await call('bridge_enable', { env: 'closed-run', minutes: 5 });
    expect(enableRes.isError).toBeFalsy();

    const bridge = getBridge(config.home, 'closed-run');
    expect(bridge).toBeDefined();
    const runUrl = bridgeUrl(siteUrl, bridge!.dir, 'run');

    const { status, json } = await rawBridgeCall(runUrl, SECRET_CLOSED, 'wp.run', {
      script: 'x.php',
      sha256: '0'.repeat(64),
      confirm: 'closed-run',
      args: [],
    });
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false });
    expect(String(json?.error)).toMatch(/désactivé/);
  });
});
