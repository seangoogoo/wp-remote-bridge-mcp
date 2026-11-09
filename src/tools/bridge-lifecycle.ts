import { randomBytes } from 'node:crypto';
import { join as posixJoin, relative as posixRelative } from 'node:path/posix';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BridgeError, type SqlResponse } from '../bridge/types.js';
import { readHtaccess, renderBridge, type BridgeRenderConfig } from '../bridge/render.js';
import { clearBridge, getBridge, recordBridge } from '../state.js';
import type { RemoteFs } from '../transport/index.js';
import { putAtomic } from '../transport/index.js';
import { envArg, requireBridge, runTool, type ToolContext } from './common.js';

/**
 * Dépôt atomique d'un fichier de la racine web : le `.tmp` est écrit dans `wrbAbs` (hors racine web),
 * puis déplacé (`rename`) directement vers `targetPath`. Jamais de `.tmp` lisible dans la racine web.
 */
async function putWebRootAtomic(fs: RemoteFs, wrbAbs: string, targetPath: string, data: Buffer | string): Promise<void> {
  const tmp = posixJoin(wrbAbs, `.deploy-${randomBytes(6).toString('hex')}.tmp`);
  await fs.put(tmp, data);
  await fs.rename(tmp, targetPath);
}

export function registerLifecycleTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('bridge_status', {
    description: 'État local du pont (déployé ?, dossier, politique) puis ping signé si déployé : version, moteur et '
      + 'version de la base, PHP, expiration du kill switch. Un pont désactivé ou absent est renvoyé comme donnée, pas comme erreur.',
    inputSchema: { env: envArg },
  }, ({ env }) => runTool(ctx, 'bridge_status', env, {}, async (e) => {
    const bridge = getBridge(ctx.config.home, e.name);
    if (!bridge) return { result: { deployed: false } };
    const base = { deployed: true, dir: bridge.dir, deployed_at: bridge.deployed_at, policy: bridge.policy };
    try {
      const ping = await ctx.call<SqlResponse>(e, 'ping');
      return { result: { ...base, reachable: true, ping } };
    } catch (err) {
      if (err instanceof BridgeError && err.kind === 'disabled') {
        return { result: { ...base, reachable: false } };
      }
      throw err;
    }
  }));

  server.registerTool('bridge_deploy', {
    description: 'Dépose bridge.php, run.php et .htaccess dans un chemin aléatoire de la racine web (généré une fois, '
      + 'réutilisé ensuite), crée wrb/ hors racine web (scripts/, logs/, nonces/) et inscrit dans le pont la politique '
      + 'allowWrite/allowRun de l\'environnement. Un redéploiement réutilise le même dossier et écrase le pont (tout '
      + 'changement de politique impose un redéploiement, I6).',
    inputSchema: { env: envArg },
  }, ({ env }) => runTool(ctx, 'bridge_deploy', env, {}, async (e) => {
    const existing = getBridge(ctx.config.home, e.name);
    const dir = existing?.dir ?? randomBytes(16).toString('hex');
    const bridgeDirAbs = posixJoin(e.transport.webRoot, dir);
    const wrbAbs = posixJoin(e.transport.privateRoot, 'wrb');

    const fs = await ctx.openFs(e);
    try {
      await fs.mkdir(wrbAbs, 0o770);
      await fs.mkdir(posixJoin(wrbAbs, 'scripts'), 0o770);
      await fs.mkdir(posixJoin(wrbAbs, 'logs'), 0o770);
      await fs.mkdir(posixJoin(wrbAbs, 'nonces'), 0o770);
      await fs.mkdir(bridgeDirAbs);

      const renderCfg: BridgeRenderConfig = {
        env: e.name,
        privateDir: posixRelative(bridgeDirAbs, wrbAbs),
        webRoot: posixRelative(bridgeDirAbs, e.transport.webRoot),
        db: e.dbCredentials.mode === 'wp-config'
          ? { mode: 'wp-config' }
          : { mode: 'include', include: e.dbCredentials.includePath, constants: e.dbCredentials.constants },
        secret: e.serverSecret,
        allowWrite: e.allowWrite,
        allowRun: e.allowRun,
        tablePrefix: e.tablePrefix,
      };

      for (const entry of ['bridge', 'run'] as const) {
        await putWebRootAtomic(fs, wrbAbs, posixJoin(bridgeDirAbs, `${entry}.php`), renderBridge(entry, renderCfg));
      }
      await putWebRootAtomic(fs, wrbAbs, posixJoin(bridgeDirAbs, '.htaccess'), readHtaccess());

      if (e.serverSecret.mode === 'file') {
        await putAtomic(fs, posixJoin(wrbAbs, 'secret'), e.secret, 0o640);
      }
    } finally {
      await fs.close();
    }

    const policy = { allowWrite: e.allowWrite, allowRun: e.allowRun };
    const deployed_at = new Date().toISOString();
    recordBridge(ctx.config.home, e.name, { dir, deployed_at, policy });
    return { result: { dir, deployed_at, policy }, audit: { status: existing ? 'redeployed' : 'deployed' } };
  }));

  server.registerTool('bridge_enable', {
    description: 'Active le pont pour une durée limitée (écrit wrb/enabled-until, dépôt atomique). Renvoie l\'expiration.',
    inputSchema: { env: envArg, minutes: z.number().int().min(1).max(480).default(120) },
  }, ({ env, minutes }) => runTool(ctx, 'bridge_enable', env, {}, async (e) => {
    requireBridge(ctx, e);
    const untilEpoch = Math.floor(Date.now() / 1000) + minutes * 60;
    const fs = await ctx.openFs(e);
    try {
      await putAtomic(fs, posixJoin(e.transport.privateRoot, 'wrb', 'enabled-until'), String(untilEpoch));
    } finally {
      await fs.close();
    }
    return { result: { enabled_until: new Date(untilEpoch * 1000).toISOString() } };
  }));

  server.registerTool('bridge_disable', {
    description: 'Désactive le pont (supprime wrb/enabled-until).',
    inputSchema: { env: envArg },
  }, ({ env }) => runTool(ctx, 'bridge_disable', env, {}, async (e) => {
    requireBridge(ctx, e);
    const fs = await ctx.openFs(e);
    try {
      await fs.delete(posixJoin(e.transport.privateRoot, 'wrb', 'enabled-until'));
    } finally {
      await fs.close();
    }
    return { result: { disabled: true } };
  }));

  server.registerTool('bridge_remove', {
    description: 'Retire le pont (bridge.php, run.php, .htaccess, dossier) et son .htaccess, puis vérifie la réponse '
      + '404. wrb/ (journaux, secret, scripts) est conservé hors racine web.',
    inputSchema: { env: envArg },
  }, ({ env }) => runTool(ctx, 'bridge_remove', env, {}, async (e) => {
    const bridge = requireBridge(ctx, e);
    const bridgeDirAbs = posixJoin(e.transport.webRoot, bridge.dir);
    const fs = await ctx.openFs(e);
    try {
      for (const name of ['bridge.php', 'run.php', '.htaccess']) {
        await fs.delete(posixJoin(bridgeDirAbs, name));
      }
      await fs.rmdir(bridgeDirAbs);
    } finally {
      await fs.close();
    }

    try {
      await ctx.call<SqlResponse>(e, 'ping');
      throw new Error('le pont répond encore après suppression (404 attendu)');
    } catch (err) {
      if (!(err instanceof BridgeError) || err.kind !== 'disabled') throw err;
    }

    clearBridge(ctx.config.home, e.name);
    return { result: { removed: true, dir: bridge.dir, note: 'wrb/ (journaux, secret, scripts) conservé hors racine web' } };
  }));
}
