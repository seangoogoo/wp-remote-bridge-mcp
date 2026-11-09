import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const BRIDGE_VERSION = '0.1.0';

/** Configuration inscrite dans le pont au dépôt (I6 : la politique ne vient jamais de la requête). */
export interface BridgeRenderConfig {
  env: string;
  /** Dossier wrb/ : absolu, ou relatif au dossier du point d'entrée déposé. */
  privateDir: string;
  /** Racine web (dossier de wp-load.php) : absolue, ou relative au dossier du point d'entrée. */
  webRoot: string;
  db:
    | { mode: 'wp-config' }
    | { mode: 'include'; include: string; constants: { name: string; user: string; password: string; host: string } };
  /** `file` : <privateDir>/secret ; `env` : constante ou variable définie par le fichier db.include. */
  secret: { mode: 'file' } | { mode: 'env'; name: string };
  allowWrite: boolean;
  allowRun: boolean;
  /** Préfixe des tables WordPress (`wp_options`, …), inscrit dans le pont pour les actions option.get/option.set. */
  tablePrefix: string;
}

export type BridgeEntry = 'bridge' | 'run';

const sourceDir = fileURLToPath(new URL('../../bridge/', import.meta.url));

/** Contenu de `bridge/htaccess`, à déposer sous `.htaccess` dans le dossier du pont (`bridge_deploy`). */
export function readHtaccess(): string {
  return readFileSync(sourceDir + 'htaccess', 'utf8');
}

/** Littéral PHP (chaînes entre apostrophes, tableaux courts) pour une valeur JSON simple. */
export function phpLiteral(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(phpLiteral).join(', ')}]`;
  if (typeof value === 'object') {
    return `[${Object.entries(value).map(([k, v]) => `${phpLiteral(k)} => ${phpLiteral(v)}`).join(', ')}]`;
  }
  throw new Error(`valeur non représentable en PHP : ${typeof value}`);
}

export function renderBridge(entry: BridgeEntry, cfg: BridgeRenderConfig): string {
  const config = {
    version: BRIDGE_VERSION,
    env: cfg.env,
    private_dir: cfg.privateDir,
    web_root: cfg.webRoot,
    db: cfg.db,
    secret: cfg.secret,
    allow_write: cfg.allowWrite,
    allow_run: cfg.allowRun,
    table_prefix: cfg.tablePrefix,
  };
  const core = readFileSync(sourceDir + 'core.php', 'utf8').replace(/^<\?php\s*/, '');
  const main = readFileSync(sourceDir + `${entry}.php`, 'utf8').replace(/^<\?php\s*/, '');
  return `<?php\n// wp-remote-bridge ${BRIDGE_VERSION} (${entry}) : fichier généré, ne pas modifier.\n`
    + `const WRB_CONFIG = ${phpLiteral(config)};\n\n${core}\n${main}`;
}
