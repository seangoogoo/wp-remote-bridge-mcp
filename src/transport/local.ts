import { mkdir, readdir, readFile, rename as fsRename, rm, rmdir as fsRmdir, chmod as fsChmod, stat, writeFile } from 'node:fs/promises';
import type { RemoteFs } from './index.js';

/** Implémentation locale de `RemoteFs` : transport `local` et support des tests (plan §5 phase 3). */
export function openLocalFs(): RemoteFs {
  return {
    async put(path, data) {
      await writeFile(path, data);
    },
    async get(path) {
      return readFile(path);
    },
    async delete(path) {
      await rm(path, { force: true });
    },
    async exists(path) {
      try {
        await stat(path);
        return true;
      } catch {
        return false;
      }
    },
    async mkdir(path, mode) {
      await mkdir(path, { recursive: true, mode });
    },
    async rmdir(path) {
      try {
        await fsRmdir(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
    async rename(from, to) {
      // `fs.rename` écrase déjà la destination sur POSIX.
      await fsRename(from, to);
    },
    async chmod(path, mode) {
      await fsChmod(path, mode);
    },
    async list(path) {
      try {
        return await readdir(path);
      } catch {
        return [];
      }
    },
    async close() {
      // rien à fermer en local
    },
  };
}
