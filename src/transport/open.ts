import { envVarName, type Env } from '../config.js';
import { openFtpFs } from './ftp.js';
import type { RemoteFs } from './index.js';
import { openLocalFs } from './local.js';
import { openSftpFs } from './sftp.js';

/** Identifiants FTP/SFTP lus dans l'environnement du processus, jamais dans `envs.json` (plan §2). */
function readCredentials(env: Env, processEnv: NodeJS.ProcessEnv): { user: string; password: string } {
  const userVar = envVarName('WRB_FTP_USER', env.name);
  const passwordVar = envVarName('WRB_FTP_PASSWORD', env.name);
  const user = processEnv[userVar];
  const password = processEnv[passwordVar];
  if (!user) throw new Error(`${userVar} absent (identifiant FTP/SFTP de l'environnement ${env.name})`);
  if (!password) throw new Error(`${passwordVar} absent (mot de passe FTP/SFTP de l'environnement ${env.name})`);
  return { user, password };
}

/** Hôte distant requis par `env.transport` pour tout transport hors `local` (garanti par `parseConfig`). */
function requireHost(env: Env): string {
  if (!env.transport.host) throw new Error(`transport.host manquant pour l'environnement ${env.name}`);
  return env.transport.host;
}

/** Ouvre le transport déclaré par `env.transport.type` (plan §5 phase 3). */
export async function openRemoteFs(env: Env, processEnv: NodeJS.ProcessEnv = process.env): Promise<RemoteFs> {
  switch (env.transport.type) {
    case 'local':
      return openLocalFs();
    case 'ftp':
    case 'ftps': {
      const { user, password } = readCredentials(env, processEnv);
      return openFtpFs({
        host: requireHost(env),
        port: env.transport.port,
        user,
        password,
        secure: env.transport.type === 'ftps',
      });
    }
    case 'sftp': {
      const { user, password } = readCredentials(env, processEnv);
      return openSftpFs({ host: requireHost(env), port: env.transport.port, username: user, password });
    }
  }
}
