// Banc d'essai du pont PHP : rend bridge.php/run.php dans un dossier temporaire qui imite un hébergement
// (racine web + dossier privé wrb/ hors racine web), lance `php -S`, et fournit des appels signés.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeBody, sign } from '../../src/bridge/client.js';
import { renderBridge, type BridgeEntry } from '../../src/bridge/render.js';
import type { BridgeAction } from '../../src/bridge/types.js';

/** Base locale de test (MariaDB Homebrew) : base et utilisateur dédiés, créés une fois. */
export const TEST_DB = { name: 'wrb_test', user: 'wrb_test', password: 'wrb_test_pw', host: '127.0.0.1' };

export function hasPhpAndDb(): boolean {
  try {
    execFileSync('php', ['-v'], { stdio: 'ignore' });
    sql('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/** Requête d'administration via le client mysql de l'utilisateur système (authentification par socket). */
export function sql(query: string, database = TEST_DB.name): string {
  return execFileSync('mysql', ['-N', '-B', database, '-e', query], { encoding: 'utf8' });
}

/**
 * Compte les requêtes reçues par le serveur contenant `marker`, via general_log (table mysql.general_log).
 * Sert à prouver qu'une requête refusée n'a jamais atteint MySQL.
 */
export async function countQueriesWith(marker: string, run: () => Promise<unknown>): Promise<number> {
  sql("SET GLOBAL log_output = 'TABLE'; SET GLOBAL general_log = 1", 'mysql');
  try {
    await run();
  } finally {
    sql('SET GLOBAL general_log = 0', 'mysql');
  }
  const out = sql(`SELECT COUNT(*) FROM mysql.general_log WHERE argument LIKE '%${marker.replace(/'/g, "''")}%' AND command_type IN ('Query','Execute','Prepare')`, 'mysql');
  return Number(out.trim());
}

export interface HarnessOptions {
  allowWrite?: boolean;
  allowRun?: boolean;
  /** Préfixe des tables WordPress baké dans le pont (option.get/option.set) ; `wp_` par défaut. */
  tablePrefix?: string;
  /** false : pas de fichier enabled-until (pont désactivé). */
  enabled?: boolean;
  /** Fichiers supplémentaires de la racine web (ex. un faux wp-load.php pour run.php). */
  webFiles?: Record<string, string>;
}

export interface RawRequest {
  body?: string;
  ts?: number;
  nonce?: string;
  sig?: string;
  method?: string;
}

export interface Harness {
  secret: string;
  root: string;
  webRoot: string;
  privateDir: string;
  url(entry: BridgeEntry): string;
  /** Appel correctement signé ; renvoie le statut HTTP et le JSON (null si corps vide). */
  call(entry: BridgeEntry, action: BridgeAction | string, payload?: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> | null }>;
  /** Requête brute, chaque élément du protocole pouvant être falsifié. */
  raw(entry: BridgeEntry, req: RawRequest): Promise<{ status: number; text: string }>;
  setEnabled(untilEpoch: number | null): void;
  logLines(): Record<string, unknown>[];
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  const srv = createServer();
  const { promise, resolve } = Promise.withResolvers<void>();
  srv.listen(0, '127.0.0.1', resolve);
  await promise;
  // net.Server.address() est une AddressInfo pour une écoute TCP.
  const { port } = srv.address() as AddressInfo;
  const closed = Promise.withResolvers<void>();
  srv.close(() => closed.resolve());
  await closed.promise;
  return port;
}

export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'wrb-'));
  const webRoot = join(root, 'www');
  const privateDir = join(root, 'wrb');
  const bridgeDir = join(webRoot, 'b' + randomBytes(6).toString('hex'));
  for (const d of [bridgeDir, join(privateDir, 'scripts')]) mkdirSync(d, { recursive: true });

  const secret = randomBytes(32).toString('hex');
  writeFileSync(join(privateDir, 'secret'), secret + '\n');
  // Fichier de secrets du site (mode include), hors racine web.
  writeFileSync(join(root, 'site-secrets.php'), `<?php
putenv('TEST_DB_NAME=${TEST_DB.name}');
putenv('TEST_DB_USER=${TEST_DB.user}');
putenv('TEST_DB_PASSWORD=${TEST_DB.password}');
putenv('TEST_DB_HOST=${TEST_DB.host}');
`);
  for (const [name, content] of Object.entries(opts.webFiles ?? {})) {
    mkdirSync(join(webRoot, name, '..'), { recursive: true });
    writeFileSync(join(webRoot, name), content);
  }

  const cfg = {
    env: 'test',
    privateDir: '../../wrb',
    webRoot: '..',
    db: { mode: 'include' as const, include: '../site-secrets.php', constants: { name: 'TEST_DB_NAME', user: 'TEST_DB_USER', password: 'TEST_DB_PASSWORD', host: 'TEST_DB_HOST' } },
    secret: { mode: 'file' as const },
    allowWrite: opts.allowWrite ?? false,
    allowRun: opts.allowRun ?? false,
    tablePrefix: opts.tablePrefix ?? 'wp_',
  };
  for (const entry of ['bridge', 'run'] as const) {
    if (existsSync(new URL(`../../bridge/${entry}.php`, import.meta.url))) {
      writeFileSync(join(bridgeDir, `${entry}.php`), renderBridge(entry, cfg));
    }
  }

  const setEnabled = (until: number | null) => {
    const f = join(privateDir, 'enabled-until');
    if (until === null) rmSync(f, { force: true });
    else writeFileSync(f, String(until));
  };
  setEnabled(opts.enabled === false ? null : Math.floor(Date.now() / 1000) + 3600);

  const port = await freePort();
  const php: ChildProcess = spawn('php', ['-d', 'display_errors=0', '-S', `127.0.0.1:${port}`, '-t', webRoot], { stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}/${bridgeDir.split('/').pop()}`;
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const raw: Harness['raw'] = async (entry, req) => {
    const body = req.body ?? encodeBody('ping', {});
    const ts = req.ts ?? Math.floor(Date.now() / 1000);
    const nonce = req.nonce ?? randomBytes(16).toString('hex');
    const sig = req.sig ?? sign(secret, ts, nonce, body);
    const res = await fetch(`${base}/${entry}.php`, {
      method: req.method ?? 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-WRB-Ts': String(ts), 'X-WRB-Nonce': nonce, 'X-WRB-Sig': sig },
      body: (req.method ?? 'POST') === 'POST' ? body : undefined,
    });
    return { status: res.status, text: await res.text() };
  };

  return {
    secret,
    root,
    webRoot,
    privateDir,
    url: (entry) => `${base}/${entry}.php`,
    raw,
    async call(entry, action, payload = {}) {
      const { status, text } = await raw(entry, { body: encodeBody(action as BridgeAction, payload) });
      return { status, json: text === '' ? null : JSON.parse(text) };
    },
    setEnabled,
    logLines() {
      const f = join(privateDir, 'logs', 'wrb.log');
      return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    async stop() {
      const { promise, resolve } = Promise.withResolvers<void>();
      php.once('exit', () => resolve());
      php.kill();
      await promise;
      rmSync(root, { recursive: true, force: true });
    },
  };
}
