/**
 * Accès fichiers distant minimal, limité au cycle de vie du pont et aux scripts wp_run.
 * Chemins : absolus du point de vue du compte distant (session SFTP/FTP, souvent chrootée),
 * séparateur `/`. Pour le transport `local`, ce sont des chemins absolus du disque local.
 */
export interface RemoteFs {
  put(path: string, data: Buffer | string): Promise<void>;
  get(path: string): Promise<Buffer>;
  /** Sans erreur si le fichier n'existe pas. */
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Récursif, sans erreur si le dossier existe déjà. `mode` appliqué au dernier niveau quand le protocole le permet. */
  mkdir(path: string, mode?: number): Promise<void>;
  /** Dossier vide ; sans erreur s'il n'existe pas. */
  rmdir(path: string): Promise<void>;
  /** Écrase la destination si elle existe. */
  rename(from: string, to: string): Promise<void>;
  /** Au mieux : sans effet si le protocole ne le permet pas (certains serveurs FTP). */
  chmod(path: string, mode: number): Promise<void>;
  /** Noms (pas chemins) des entrées d'un dossier ; [] s'il n'existe pas. */
  list(path: string): Promise<string[]>;
  close(): Promise<void>;
}

/** Dépôt atomique (plan §7 phase 3) : écriture sous `.tmp`, puis `rename`. */
export async function putAtomic(fs: RemoteFs, path: string, data: Buffer | string, mode?: number): Promise<void> {
  const tmp = `${path}.tmp`;
  await fs.put(tmp, data);
  if (mode !== undefined) await fs.chmod(tmp, mode);
  await fs.rename(tmp, path);
}
