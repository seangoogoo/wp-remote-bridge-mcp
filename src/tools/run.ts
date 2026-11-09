import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { join as posixJoin } from 'node:path/posix';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { sha256Hex } from '../bridge/client.js';
import type { RunResponse } from '../bridge/types.js';
import { getScript, recordScript, removeScript } from '../state.js';
import { putAtomic } from '../transport/index.js';
import { envArg, requireBridge, runTool, type ToolContext } from './common.js';

const scriptArg = z.string().regex(/^[A-Za-z0-9._-]+\.php$/, 'nom de fichier .php simple attendu');

export function registerRunTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('wp_script_upload', {
    description: 'Téléverse un script PHP local dans wrb/scripts/ (hors racine web) et renvoie son SHA-256.',
    inputSchema: { env: envArg, localPath: z.string().min(1) },
  }, ({ env, localPath }) => runTool(ctx, 'wp_script_upload', env, {}, async (e) => {
    requireBridge(ctx, e);
    const name = basename(localPath);
    if (!scriptArg.safeParse(name).success) {
      throw new Error(`nom de script invalide : « ${name} » (lettres, chiffres, « . », « _ », « - », extension .php)`);
    }
    const data = readFileSync(localPath);
    const sha256 = sha256Hex(data);
    const fs = await ctx.openFs(e);
    try {
      await putAtomic(fs, posixJoin(e.transport.privateRoot, 'wrb', 'scripts', name), data);
    } finally {
      await fs.close();
    }
    const uploaded_at = new Date().toISOString();
    recordScript(ctx.config.home, e.name, name, { sha256, uploaded_at });
    return { result: { script: name, sha256, uploaded_at }, audit: { script: name } };
  }));

  server.registerTool('wp_run', {
    description: 'Exécute un script déjà téléversé (wp_script_upload) avec WordPress chargé (équivalent wp eval-file). '
      + 'Exige allowRun et confirm = nom de l\'environnement. Scripts longs : avancer par lots '
      + '(<étiquette> [décalage] [limite]) et enchaîner les appels jusqu\'à « terminé ».',
    inputSchema: {
      env: envArg,
      script: scriptArg,
      args: z.array(z.string()).default([]),
      user: z.string().optional().describe('Login WordPress (équivalent --user=)'),
      defines: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.union([z.string(), z.number(), z.boolean()])).optional(),
      confirm: z.string().describe('Doit être égal au nom de l\'environnement'),
    },
  }, ({ env, script, args, user, defines, confirm }) => runTool(ctx, 'wp_run', env, { script, args }, async (e) => {
    if (!e.allowRun) {
      throw new Error(`wp_run désactivé pour l'environnement « ${e.name} » (allowRun)`);
    }
    if (confirm !== e.name) {
      throw new Error(`confirm doit être égal au nom de l'environnement (« ${e.name} »)`);
    }
    const known = getScript(ctx.config.home, e.name, script);
    if (!known) {
      throw new Error(`script « ${script} » inconnu pour « ${e.name} » ; téléversez-le d'abord avec wp_script_upload`);
    }
    const payload: Record<string, unknown> = { script, sha256: known.sha256, args, confirm };
    if (user !== undefined) payload.user = user;
    if (defines !== undefined) payload.defines = defines;
    const res = await ctx.call<RunResponse>(e, 'wp.run', payload);
    return { result: { output: res.output, status: res.status }, audit: { status: res.status }, isError: res.status === 'error' };
  }));

  server.registerTool('wp_script_remove', {
    description: 'Supprime un script de wrb/scripts/.',
    inputSchema: { env: envArg, script: scriptArg },
  }, ({ env, script }) => runTool(ctx, 'wp_script_remove', env, { script }, async (e) => {
    requireBridge(ctx, e);
    const fs = await ctx.openFs(e);
    try {
      await fs.delete(posixJoin(e.transport.privateRoot, 'wrb', 'scripts', script));
    } finally {
      await fs.close();
    }
    removeScript(ctx.config.home, e.name, script);
    return { result: { removed: true, script } };
  }));
}
