import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BackupRecord {
  ref: string;
  env: string;
  table: string;
  path: string;
  rows: number;
  /** ISO 8601. */
  created_at: string;
}

export interface ScriptRecord {
  sha256: string;
  /** ISO 8601. */
  uploaded_at: string;
}

export interface BridgeRecord {
  /** Nom de dossier aléatoire, sous `transport.webRoot`, généré une fois par environnement. */
  dir: string;
  /** ISO 8601. */
  deployed_at: string;
  /** Politique inscrite dans le pont rendu au dernier dépôt (I6 : changer la politique impose un redéploiement). */
  policy: { allowWrite: boolean; allowRun: boolean };
}

export interface State {
  backups: BackupRecord[];
  /** `scripts[env][name]`, rempli par wp_script_upload. */
  scripts: Record<string, Record<string, ScriptRecord>>;
  /** `bridges[env]`, rempli par bridge_deploy. */
  bridges: Record<string, BridgeRecord>;
}

export function loadState(home: string): State {
  const path = join(home, 'state.json');
  if (!existsSync(path)) return { backups: [], scripts: {}, bridges: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<State>;
  return { backups: parsed.backups ?? [], scripts: parsed.scripts ?? {}, bridges: parsed.bridges ?? {} };
}


/** Écriture atomique (`.tmp` puis `rename`), mode 600 : jamais d'état local à moitié écrit. */
export function saveState(home: string, state: State): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = join(home, 'state.json.tmp');
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, join(home, 'state.json'));
}

/** Enregistre une sauvegarde produite par `db_backup_table` (I7). */
export function recordBackup(home: string, record: BackupRecord): void {
  const state = loadState(home);
  state.backups.push(record);
  saveState(home, state);
}

/** Dernière sauvegarde connue sous cette référence, quel que soit son âge ; `undefined` si inconnue. */
export function findBackupByRef(home: string, ref: string): BackupRecord | undefined {
  return loadState(home).backups.find((b) => b.ref === ref);
}

/** Enregistre un script téléversé (`wp_script_upload`). */
export function recordScript(home: string, env: string, name: string, record: ScriptRecord): void {
  const state = loadState(home);
  state.scripts[env] ??= {};
  state.scripts[env][name] = record;
  saveState(home, state);
}

/** Empreinte connue d'un script déjà téléversé pour cet environnement, ou `undefined`. */
export function getScript(home: string, env: string, name: string): ScriptRecord | undefined {
  return loadState(home).scripts[env]?.[name];
}

/** Retire un script du suivi local (`wp_script_remove`). */
export function removeScript(home: string, env: string, name: string): void {
  const state = loadState(home);
  if (state.scripts[env]) delete state.scripts[env][name];
  saveState(home, state);
}

/** Enregistre (ou met à jour) le pont déployé pour un environnement (`bridge_deploy`). */
export function recordBridge(home: string, env: string, record: BridgeRecord): void {
  const state = loadState(home);
  state.bridges[env] = record;
  saveState(home, state);
}

/** Pont connu pour cet environnement, ou `undefined` s'il n'a jamais été déployé (ou a été retiré). */
export function getBridge(home: string, env: string): BridgeRecord | undefined {
  return loadState(home).bridges[env];
}

/** Oublie le pont d'un environnement (`bridge_remove`, après vérification du 404). */
export function clearBridge(home: string, env: string): void {
  const state = loadState(home);
  delete state.bridges[env];
  saveState(home, state);
}
