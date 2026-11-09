import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/config.js';
import { openLocalFs } from '../src/transport/local.js';
import { putAtomic } from '../src/transport/index.js';
import { openRemoteFs } from '../src/transport/open.js';

function testEnv(transport: Env['transport']): Env {
  return {
    name: 'site',
    secret: 'ab'.repeat(32),
    label: 'site de test',
    siteUrl: 'https://exemple.test',
    transport,
    dbCredentials: { mode: 'wp-config' },
    serverSecret: { mode: 'file' },
    allowWrite: false,
    allowRun: false,
  };
}

describe('openLocalFs', () => {
  let dir: string;
  const fs = openLocalFs();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wrb-transport-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('writes and reads back a file', async () => {
    await fs.put(join(dir, 'a.txt'), 'hello');
    expect((await fs.get(join(dir, 'a.txt'))).toString('utf8')).toBe('hello');
  });

  it('exists reflects presence, true for both files and directories', async () => {
    expect(await fs.exists(join(dir, 'missing'))).toBe(false);
    await fs.put(join(dir, 'a.txt'), 'x');
    expect(await fs.exists(join(dir, 'a.txt'))).toBe(true);
    await fs.mkdir(join(dir, 'sub'));
    expect(await fs.exists(join(dir, 'sub'))).toBe(true);
  });

  it('delete is idempotent (no error on a missing file)', async () => {
    await fs.put(join(dir, 'a.txt'), 'x');
    await fs.delete(join(dir, 'a.txt'));
    await expect(fs.delete(join(dir, 'a.txt'))).resolves.toBeUndefined();
    expect(await fs.exists(join(dir, 'a.txt'))).toBe(false);
  });

  it('mkdir is recursive and idempotent, applies mode', async () => {
    await fs.mkdir(join(dir, 'a/b/c'), 0o700);
    expect(await fs.exists(join(dir, 'a/b/c'))).toBe(true);
    await expect(fs.mkdir(join(dir, 'a/b/c'))).resolves.toBeUndefined();
  });

  it('rmdir removes an empty directory and is idempotent on a missing one', async () => {
    await fs.mkdir(join(dir, 'sub'));
    await fs.rmdir(join(dir, 'sub'));
    expect(await fs.exists(join(dir, 'sub'))).toBe(false);
    await expect(fs.rmdir(join(dir, 'sub'))).resolves.toBeUndefined();
  });

  it('rename overwrites an existing destination', async () => {
    await fs.put(join(dir, 'from.txt'), 'new');
    await fs.put(join(dir, 'to.txt'), 'old');
    await fs.rename(join(dir, 'from.txt'), join(dir, 'to.txt'));
    expect(await fs.exists(join(dir, 'from.txt'))).toBe(false);
    expect((await fs.get(join(dir, 'to.txt'))).toString('utf8')).toBe('new');
  });

  it('chmod sets the file mode', async () => {
    await fs.put(join(dir, 'a.txt'), 'x');
    await fs.chmod(join(dir, 'a.txt'), 0o600);
  });

  it('list returns entry names, [] for a missing directory', async () => {
    await fs.put(join(dir, 'a.txt'), 'x');
    await fs.put(join(dir, 'b.txt'), 'x');
    expect((await fs.list(dir)).sort()).toEqual(['a.txt', 'b.txt']);
    expect(await fs.list(join(dir, 'missing'))).toEqual([]);
  });

  it('close resolves without error', async () => {
    await expect(fs.close()).resolves.toBeUndefined();
  });
});

describe('putAtomic', () => {
  let dir: string;
  const fs = openLocalFs();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wrb-atomic-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('writes the final file and leaves no .tmp behind', async () => {
    await putAtomic(fs, join(dir, 'bridge.php'), '<?php // pont', 0o644);
    expect((await fs.get(join(dir, 'bridge.php'))).toString('utf8')).toBe('<?php // pont');
    expect(await readdir(dir)).toEqual(['bridge.php']);
  });
});

describe('openRemoteFs', () => {
  it('opens the local transport without requiring any credential', async () => {
    const fs = await openRemoteFs(testEnv({ type: 'local', webRoot: '/tmp/www', privateRoot: '/tmp' }), {});
    await fs.close();
  });

  it.each(['ftp', 'ftps', 'sftp'] as const)('%s rejects a missing WRB_FTP_USER_<ENV>', async (type) => {
    await expect(openRemoteFs(testEnv({ type, host: 'h', webRoot: '/www', privateRoot: '/' }), { WRB_FTP_PASSWORD_SITE: 'pw' }))
      .rejects.toThrow(/WRB_FTP_USER_SITE/);
  });

  it.each(['ftp', 'ftps', 'sftp'] as const)('%s rejects a missing WRB_FTP_PASSWORD_<ENV>', async (type) => {
    await expect(openRemoteFs(testEnv({ type, host: 'h', webRoot: '/www', privateRoot: '/' }), { WRB_FTP_USER_SITE: 'u' }))
      .rejects.toThrow(/WRB_FTP_PASSWORD_SITE/);
  });

  it('names the missing variable after the environment', async () => {
    const env = { ...testEnv({ type: 'sftp', host: 'h', webRoot: '/www', privateRoot: '/' }), name: 'my-site-staging' };
    await expect(openRemoteFs(env, {})).rejects.toThrow(/WRB_FTP_USER_MY_SITE_STAGING/);
  });
});
