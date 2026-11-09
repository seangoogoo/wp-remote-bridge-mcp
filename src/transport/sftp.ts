import { Readable } from 'node:stream';
import SftpClient from 'ssh2-sftp-client';
import type { RemoteFs } from './index.js';

export interface SftpOptions {
  host: string;
  port?: number;
  username: string;
  password: string;
}

/** Délai de connexion (poignée de main SSH) et de réponse des commandes. */
const CONNECT_TIMEOUT_MS = 20_000;

/** Implémentation SFTP de `RemoteFs` via `ssh2-sftp-client` (plan §5 phase 3). */
export async function openSftpFs(opts: SftpOptions): Promise<RemoteFs> {
  const client = new SftpClient();
  await client.connect({
    host: opts.host,
    port: opts.port ?? 22,
    username: opts.username,
    password: opts.password,
    readyTimeout: CONNECT_TIMEOUT_MS,
  });

  async function exists(path: string): Promise<boolean> {
    return (await client.exists(path)) !== false;
  }

  return {
    async put(path, data) {
      // `put` traite une chaîne comme un chemin de fichier local : on force toujours un flux depuis un Buffer.
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
      await client.put(Readable.from(buffer), path);
    },
    async get(path) {
      return (await client.get(path)) as Buffer;
    },
    async delete(path) {
      await client.delete(path, true);
    },
    exists,
    async mkdir(path, mode) {
      await client.mkdir(path, true);
      if (mode !== undefined) await client.chmod(path, mode);
    },
    async rmdir(path) {
      if (!(await exists(path))) return;
      await client.rmdir(path, false);
    },
    /** Le protocole SFTP ne garantit pas l'écrasement : extension POSIX si disponible, sinon suppression puis renommage. */
    async rename(from, to) {
      try {
        await client.posixRename(from, to);
        return;
      } catch {
        // extension POSIX non supportée par ce serveur
      }
      if (await exists(to)) await client.delete(to, true);
      await client.rename(from, to);
    },
    async chmod(path, mode) {
      await client.chmod(path, mode);
    },
    async list(path) {
      try {
        return (await client.list(path)).map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    async close() {
      await client.end();
    },
  };
}
