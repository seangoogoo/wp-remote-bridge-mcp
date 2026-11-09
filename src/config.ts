import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalize as posixNormalize } from 'node:path/posix';
import { z } from 'zod';

/** Chemin normalisé, sans slash final (sauf racine `/`). */
function normalizePosix(p: string): string {
  const n = posixNormalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/** `child` est-il égal à `parent`, ou un sous-chemin de `parent`, en POSIX ? */
function isPosixInside(parent: string, child: string): boolean {
  const p = normalizePosix(parent);
  const c = normalizePosix(child);
  if (p === '/') return true;
  return c === p || c.startsWith(`${p}/`);
}

const transportSchema = z.object({
  type: z.enum(['local', 'ftp', 'ftps', 'sftp']),
  host: z.string().min(1).optional(),
  port: z.number().int().positive().optional(),
  webRoot: z.string().min(1),
  /** `wrb/` y est déposé (hors racine web) : doit rester hors de `webRoot`. */
  privateRoot: z.string().min(1),
}).refine((t) => t.type === 'local' || t.host !== undefined, { message: 'transport.host requis hors transport local' })
  .refine((t) => !isPosixInside(t.webRoot, t.privateRoot), {
    message: 'transport.privateRoot ne doit pas être dans transport.webRoot (wrb/ doit rester hors racine web)',
    path: ['privateRoot'],
  });

const dbCredentialsSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('wp-config') }),
  z.object({
    mode: z.literal('include'),
    includePath: z.string().min(1),
    constants: z.object({ name: z.string(), user: z.string(), password: z.string(), host: z.string() }),
  }),
]);

/** Secret HMAC côté serveur : fichier déposé par `bridge_deploy` (`file`), ou constante déjà exposée par le
 * fichier de secrets du site (`env`), ce qui exige `dbCredentials.mode === 'include'`. */
const serverSecretSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('file') }),
  z.object({ mode: z.literal('env'), name: z.string().min(1) }),
]);

const envSchema = z.object({
  label: z.string().min(1),
  /** URL de base du site (https), sans le chemin du pont : le chemin aléatoire vit dans l'état local. */
  siteUrl: z.url({ protocol: /^https?$/ }),
  transport: transportSchema,
  dbCredentials: dbCredentialsSchema.default({ mode: 'wp-config' }),
  serverSecret: serverSecretSchema.default({ mode: 'file' }),
  /** Politique I6, inscrite dans le pont au dépôt : écriture SQL et wp_run fermés par défaut. */
  allowWrite: z.boolean().default(false),
  allowRun: z.boolean().default(false),
  /** Préfixe des tables WordPress (`wp_options`, …), utilisé par les outils de confort wp_option_*. */
  tablePrefix: z.string().regex(/^[A-Za-z0-9_]+$/).default('wp_'),
}).refine((e) => e.serverSecret.mode !== 'env' || e.dbCredentials.mode === 'include', {
  message: 'serverSecret.mode "env" exige dbCredentials.mode "include" (le secret vient du même fichier de secrets)',
  path: ['serverSecret'],
});

const envsFileSchema = z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'nom d\'environnement : minuscules, chiffres, tirets'), envSchema);

export type EnvConfig = z.infer<typeof envSchema>;

export interface Env extends EnvConfig {
  name: string;
  /** Secret HMAC lu dans l'environnement du processus, jamais dans envs.json. */
  secret: string;
}

export interface Config {
  envs: Map<string, Env>;
  /** État local et journal d'audit (~/.wp-remote-bridge par défaut). */
  home: string;
}

/** `my-site-staging` → `WRB_SECRET_MY_SITE_STAGING`. */
export function envVarName(prefix: string, envName: string): string {
  return `${prefix}_${envName.toUpperCase().replace(/-/g, '_')}`;
}

export function parseConfig(json: unknown, processEnv: NodeJS.ProcessEnv): Config {
  const parsed = envsFileSchema.parse(json);
  const envs = new Map<string, Env>();
  for (const [name, cfg] of Object.entries(parsed)) {
    const secretVar = envVarName('WRB_SECRET', name);
    const secret = processEnv[secretVar];
    if (!secret || !/^[0-9a-f]{64}$/.test(secret)) {
      throw new Error(`${secretVar} absent ou invalide (64 caractères hexadécimaux attendus, voir npm run gen-secret)`);
    }
    envs.set(name, { ...cfg, name, secret });
  }
  return { envs, home: processEnv.WRB_HOME ?? join(homedir(), '.wp-remote-bridge') };
}

export function loadConfig(processEnv: NodeJS.ProcessEnv = process.env): Config {
  const path = processEnv.WRB_ENVS;
  if (!path) throw new Error('WRB_ENVS doit pointer vers le fichier envs.json');
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')), processEnv);
}
