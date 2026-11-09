import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';

const SECRET = 'cd'.repeat(32);
const base = {
  label: 'pré-prod',
  siteUrl: 'https://exemple.test',
  transport: { type: 'sftp', host: 'h', webRoot: '/www', privateRoot: '/' },
};

describe('parseConfig', () => {
  it('reads the HMAC secret from the process env, named after the environment', () => {
    const cfg = parseConfig({ 'site-preprod': base }, { WRB_SECRET_SITE_PREPROD: SECRET, WRB_HOME: '/tmp/wrb' });
    const env = cfg.envs.get('site-preprod')!;
    expect(env.secret).toBe(SECRET);
    expect(env.allowWrite).toBe(false);
    expect(env.allowRun).toBe(false);
    expect(env.tablePrefix).toBe('wp_');
    expect(env.dbCredentials).toEqual({ mode: 'wp-config' });
    expect(env.serverSecret).toEqual({ mode: 'file' });
    expect(cfg.home).toBe('/tmp/wrb');
  });

  it.each([
    ['missing secret', {}],
    ['secret too short', { WRB_SECRET_SITE: 'abc' }],
  ])('rejects %s', (_name, processEnv) => {
    expect(() => parseConfig({ site: base }, processEnv)).toThrow(/WRB_SECRET_SITE/);
  });

  it('rejects a remote transport without host', () => {
    expect(() => parseConfig({ site: { ...base, transport: { type: 'sftp', webRoot: '/www', privateRoot: '/' } } }, { WRB_SECRET_SITE: SECRET }))
      .toThrow(/host/);
  });

  it('rejects a transport without privateRoot', () => {
    expect(() => parseConfig({ site: { ...base, transport: { type: 'sftp', host: 'h', webRoot: '/www' } } }, { WRB_SECRET_SITE: SECRET }))
      .toThrow();
  });

  it('rejects a privateRoot nested inside webRoot', () => {
    expect(() => parseConfig(
      { site: { ...base, transport: { type: 'sftp', host: 'h', webRoot: '/www', privateRoot: '/www/private' } } },
      { WRB_SECRET_SITE: SECRET },
    )).toThrow(/privateRoot/);
  });

  it('accepts a privateRoot that is a parent of webRoot (chroot layout)', () => {
    const cfg = parseConfig(
      { site: { ...base, transport: { type: 'sftp', host: 'h', webRoot: '/www', privateRoot: '/' } } },
      { WRB_SECRET_SITE: SECRET },
    );
    expect(cfg.envs.get('site')!.transport.privateRoot).toBe('/');
  });

  it('rejects serverSecret.mode "env" without dbCredentials.mode "include"', () => {
    expect(() => parseConfig(
      { site: { ...base, serverSecret: { mode: 'env', name: 'WRB_SECRET_FROM_SITE' } } },
      { WRB_SECRET_SITE: SECRET },
    )).toThrow(/serverSecret/);
  });

  it('rejects an invalid tablePrefix', () => {
    expect(() => parseConfig(
      { site: { ...base, tablePrefix: 'wp-' } },
      { WRB_SECRET_SITE: SECRET },
    )).toThrow();
  });

  it('accepts a custom tablePrefix', () => {
    const cfg = parseConfig({ site: { ...base, tablePrefix: 'wp2_' } }, { WRB_SECRET_SITE: SECRET });
    expect(cfg.envs.get('site')!.tablePrefix).toBe('wp2_');
  });

  it('accepts serverSecret.mode "env" with dbCredentials.mode "include"', () => {
    const cfg = parseConfig({
      site: {
        ...base,
        dbCredentials: { mode: 'include', includePath: '../secrets.php', constants: { name: 'N', user: 'U', password: 'P', host: 'H' } },
        serverSecret: { mode: 'env', name: 'WRB_SECRET_FROM_SITE' },
      },
    }, { WRB_SECRET_SITE: SECRET });
    expect(cfg.envs.get('site')!.serverSecret).toEqual({ mode: 'env', name: 'WRB_SECRET_FROM_SITE' });
  });

  it('accepts the committed envs.example.json shape', () => {
    const example: unknown = JSON.parse(readFileSync(new URL('../envs.example.json', import.meta.url), 'utf8'));
    const cfg = parseConfig(example, { WRB_SECRET_LOCAL: SECRET, WRB_SECRET_STAGING: SECRET, WRB_SECRET_PRODUCTION: SECRET });
    expect([...cfg.envs.keys()]).toEqual(['local', 'staging', 'production']);
  });
});
