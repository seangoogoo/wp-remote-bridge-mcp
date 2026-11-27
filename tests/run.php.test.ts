// Tests d'intégration de bridge/run.php : `php -S` + faux wp-load.php (tests/fixtures/wp/wp-load.php).
// Les refus doivent prouver l'absence d'exécution (un marqueur fichier écrit par le script de test
// resterait absent) ; voir tests/helpers/bridge-harness.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/bridge/client.js';
import { hasPhpAndDb, startHarness, type Harness } from './helpers/bridge-harness.js';

const WP_LOAD = readFileSync(new URL('./fixtures/wp/wp-load.php', import.meta.url), 'utf8');

/** Littéral PHP entre apostrophes (même convention que src/bridge/render.ts). */
function phpStr(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Dépose un script wp_run dans <privateDir>/scripts/ et renvoie son empreinte réelle. */
function deployScript(h: Harness, name: string, content: string): string {
  writeFileSync(join(h.privateDir, 'scripts', name), content);
  return sha256Hex(content);
}

/** Script qui prouve qu'il a tourné en écrivant un fichier marqueur hors racine web. */
function markerScript(markerPath: string): string {
  return `<?php\nfile_put_contents(${phpStr(markerPath)}, 'ran');\n`;
}

describe.skipIf(!hasPhpAndDb())('run.php', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({ allowRun: true, webFiles: { 'wp-load.php': WP_LOAD } });
  });

  afterAll(async () => {
    await h.stop();
  });

  it('refuses a missing script without executing anything', async () => {
    const { status, json } = await h.call('run', 'wp.run', {
      script: 'does-not-exist.php',
      sha256: '0'.repeat(64),
      confirm: 'test',
    });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
  });

  it('refuses a wrong sha256 without executing the script', async () => {
    const marker = join(h.privateDir, 'wrong-sha.marker');
    const hash = deployScript(h, 'wrong-sha.php', markerScript(marker));
    const { status, json } = await h.call('run', 'wp.run', {
      script: 'wrong-sha.php',
      sha256: hash === '1'.repeat(64) ? '2'.repeat(64) : '1'.repeat(64),
      confirm: 'test',
    });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses to run when allowRun is false, without executing the script', async () => {
    const off = await startHarness({ allowRun: false, webFiles: { 'wp-load.php': WP_LOAD } });
    try {
      const marker = join(off.privateDir, 'no-run.marker');
      const hash = deployScript(off, 'no-run.php', markerScript(marker));
      const { status, json } = await off.call('run', 'wp.run', {
        script: 'no-run.php',
        sha256: hash,
        confirm: 'test',
      });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await off.stop();
    }
  });

  it('refuses a wrong confirm without executing the script', async () => {
    const marker = join(h.privateDir, 'wrong-confirm.marker');
    const hash = deployScript(h, 'wrong-confirm.php', markerScript(marker));
    const { status, json } = await h.call('run', 'wp.run', {
      script: 'wrong-confirm.php',
      sha256: hash,
      confirm: 'not-the-env',
    });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a script name outside wrb/scripts/ (path traversal), without executing it', async () => {
    const marker = join(h.privateDir, 'traversal.marker');
    const outside = join(h.privateDir, 'x.php');
    writeFileSync(outside, markerScript(marker));
    const { status, json } = await h.call('run', 'wp.run', {
      script: '../x.php',
      sha256: sha256Hex(readFileSync(outside, 'utf8')),
      confirm: 'test',
    });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('stops the script at WP_CLI::error() and reports status error', async () => {
    const marker = join(h.privateDir, 'halt.marker');
    const hash = deployScript(
      h,
      'halt.php',
      `<?php\nWP_CLI::log('before');\nWP_CLI::error('boom');\nfile_put_contents(${phpStr(marker)}, 'ran');\n`,
    );
    const { status, json } = await h.call('run', 'wp.run', { script: 'halt.php', sha256: hash, confirm: 'test' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: 'error', output: ['before', 'boom'] });
    expect(existsSync(marker)).toBe(false);
  });

  it('applies defines before including the script', async () => {
    const hash = deployScript(
      h,
      'defines.php',
      `<?php\nWP_CLI::log('value=' . (defined('WRB_TEST_DEFINE') ? WRB_TEST_DEFINE : 'missing'));\n`,
    );
    const { status, json } = await h.call('run', 'wp.run', {
      script: 'defines.php',
      sha256: hash,
      confirm: 'test',
      defines: { WRB_TEST_DEFINE: 'hello' },
    });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: 'success', output: ['value=hello'] });
  });

  it('passes positional args', async () => {
    const hash = deployScript(h, 'args.php', `<?php\nWP_CLI::log('args=' . implode(',', $args));\n`);
    const { status, json } = await h.call('run', 'wp.run', {
      script: 'args.php',
      sha256: hash,
      confirm: 'test',
      args: ['a', 'b', 'c'],
    });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: 'success', output: ['args=a,b,c'] });
  });

  it('applies wp_set_current_user from the user login', async () => {
    const hash = deployScript(h, 'user.php', `<?php\nWP_CLI::log('user=' . get_current_user_id());\n`);
    const { status, json } = await h.call('run', 'wp.run', {
      script: 'user.php',
      sha256: hash,
      confirm: 'test',
      user: 'admin',
    });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: 'success', output: ['user=7'] });
  });

  it('captures log/warning/success and echo output in order', async () => {
    const hash = deployScript(
      h,
      'order.php',
      `<?php\necho "a\\n";\nWP_CLI::log('b');\necho "c\\n";\nWP_CLI::warning('d');\nWP_CLI::success('e');\n`,
    );
    const { status, json } = await h.call('run', 'wp.run', { script: 'order.php', sha256: hash, confirm: 'test' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: 'success', output: ['a', 'b', 'c', 'd', 'e'] });
  });

  it('rejects WP_CLI::runcommand() and reports status error', async () => {
    const hash = deployScript(
      h,
      'runcommand.php',
      `<?php\nWP_CLI::log('start');\nWP_CLI::runcommand('plugin list');\nWP_CLI::log('never');\n`,
    );
    const { status, json } = await h.call('run', 'wp.run', { script: 'runcommand.php', sha256: hash, confirm: 'test' });
    expect(status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.status).toBe('error');
    expect(json?.output).toEqual(['start', "WP_CLI::runcommand() non pris en charge"]);
  });

  it('lets a script declare a WP-CLI command class (extensions such as Redirection do it at load)', async () => {
    const hash = deployScript(
      h,
      'cli-command.php',
      `<?php\nclass Wrb_Test_Cli extends WP_CLI_Command {}\nWP_CLI::add_command('wrb-test', 'Wrb_Test_Cli');\nWP_CLI::log('ok');\n`,
    );
    const { status, json } = await h.call('run', 'wp.run', { script: 'cli-command.php', sha256: hash, confirm: 'test' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, status: 'success', output: ['ok'] });
  });

  it.each([
    ['an exception during wp-load.php', 'load-throw.php', `<?php\nWP_CLI::log('never');\n`, { WRB_FIXTURE_THROW_ON_LOAD: 1 }, 'exception pendant le chargement de WordPress : extension cassée au chargement'],
    ['exit in the script', 'exit.php', `<?php\nWP_CLI::log('start');\nexit;\n`, {}, 'arrêt prématuré (exit/die) pendant wp-load.php ou le script'],
    ['a fatal error in the script', 'fatal.php', `<?php\nfunction wrb_dup() {}\nfunction wrb_dup() {}\n`, {}, 'erreur fatale : '],
  ])('logs %s in wrb.log and answers JSON 500 (I9)', async (_label, name, content, defines, error) => {
    const hash = deployScript(h, name, content);
    const { status, json } = await h.call('run', 'wp.run', { script: name, sha256: hash, confirm: 'test', defines });
    expect(status).toBe(500);
    expect(json?.ok).toBe(false);
    expect(String(json?.error)).toContain(error);
    const entries = h.logLines().filter((e) => e.script === name || String(e.error).startsWith(error));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ event: 'error', action: 'wp.run' });
  });

  it('rejects a SQL action with 400 "action inconnue"', async () => {
    const { status, json } = await h.call('run', 'query.read', { sql: 'SELECT 1', params: [], limit: 1 });
    expect(status).toBe(400);
    expect(json).toMatchObject({ ok: false, error: 'action inconnue' });
  });
});
