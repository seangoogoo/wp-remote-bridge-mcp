import { basename, dirname } from 'node:path/posix';
import { Readable, Writable } from 'node:stream';
import { Client } from 'basic-ftp';
import type { RemoteFs } from './index.js';

export interface FtpOptions {
  host: string;
  port?: number;
  user: string;
  password: string;
  /** TLS explicite (FTPS) si vrai ; FTP en clair sinon. */
  secure: boolean;
}

/** Délai de connexion et d'inactivité des sockets. */
const CONNECT_TIMEOUT_MS = 20_000;

/** Implémentation FTP/FTPS (TLS explicite) de `RemoteFs` via `basic-ftp` (plan §5 phase 3). */
export async function openFtpFs(opts: FtpOptions): Promise<RemoteFs> {
  const client = new Client(CONNECT_TIMEOUT_MS);
  await client.access({
    host: opts.host,
    port: opts.port,
    user: opts.user,
    password: opts.password,
    secure: opts.secure,
  });

  async function listNames(path: string): Promise<string[]> {
    try {
      return (await client.list(path)).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  async function exists(path: string): Promise<boolean> {
    return (await listNames(dirname(path))).includes(basename(path));
  }

  /** Au mieux : tous les hébergeurs FTP ne supportent pas SITE CHMOD. */
  async function chmod(path: string, mode: number): Promise<void> {
    try {
      await client.send(`SITE CHMOD ${mode.toString(8)} ${path}`);
    } catch {
      // ignoré : SITE CHMOD non supporté par ce serveur
    }
  }

  return {
    async put(path, data) {
      // `uploadFrom` traite une chaîne comme un chemin local : on force toujours un flux depuis un Buffer.
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
      await client.uploadFrom(Readable.from(buffer), path);
    },
    async get(path) {
      const chunks: Buffer[] = [];
      await client.downloadTo(
        new Writable({
          write(chunk: Buffer, _encoding, callback) {
            chunks.push(chunk);
            callback();
          },
        }),
        path,
      );
      return Buffer.concat(chunks);
    },
    async delete(path) {
      await client.remove(path, true);
    },
    exists,
    async mkdir(path, mode) {
      await client.ensureDir(path);
      if (mode !== undefined) await chmod(path, mode);
    },
    async rmdir(path) {
      if (!(await exists(path))) return;
      await client.removeEmptyDir(path);
    },
    /** La plupart des serveurs FTP écrasent déjà la destination ; repli suppression + renommage sinon. */
    async rename(from, to) {
      try {
        await client.rename(from, to);
      } catch {
        await client.remove(to, true);
        await client.rename(from, to);
      }
    },
    chmod,
    list: listNames,
    async close() {
      client.close();
    },
  };
}
