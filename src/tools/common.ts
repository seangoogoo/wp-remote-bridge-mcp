import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { appendAudit, type AuditInput } from '../audit.js';
import { bridgeUrl, callBridge, entryForAction, type CallOptions } from '../bridge/client.js';
import type { BridgeAction } from '../bridge/types.js';
import type { Config, Env } from '../config.js';
import { findBackupByRef, getBridge, type BridgeRecord } from '../state.js';
import type { RemoteFs } from '../transport/index.js';
import { openRemoteFs } from '../transport/open.js';

/** Appel signé au pont : l'URL réelle (dossier déposé, point d'entrée selon l'action) est résolue par l'implémentation. */
export type CallFn = <T extends { ok: boolean; error?: string }>(
  env: Env,
  action: BridgeAction,
  payload?: Record<string, unknown>,
  opts?: CallOptions,
) => Promise<T>;

export interface ToolContext {
  config: Config;
  call: CallFn;
  /** Ouvre une connexion RemoteFs pour le cycle de vie du pont et les scripts wp_run (fermée par l'appelant). */
  openFs: (env: Env) => Promise<RemoteFs>;
}

export const envArg = z.string().describe('Nom de l\'environnement (clé de envs.json)');

export function resolveEnv(ctx: ToolContext, name: string): Env {
  const env = ctx.config.envs.get(name);
  if (!env) throw new Error(`environnement inconnu : ${name} (connus : ${[...ctx.config.envs.keys()].join(', ')})`);
  return env;
}

/** Pont déjà déployé pour cet environnement (état local), ou erreur explicite sinon. */
export function requireBridge(ctx: ToolContext, env: Env): BridgeRecord {
  const bridge = getBridge(ctx.config.home, env.name);
  if (!bridge) throw new Error(`pont non déployé pour « ${env.name} » ; lancez bridge_deploy d'abord`);
  return bridge;
}

/** I7 : âge maximal d'un backup_ref avant de ne plus être considéré « frais ». */
export const MAX_BACKUP_AGE_MS = 30 * 60 * 1000;

/**
 * I7 : exige au moins un `backup_ref` (parmi `refs`) valide — même environnement, même table, moins de
 * 30 min — sinon lève une erreur explicite (reprise par `runTool` en résultat `isError`).
 */
export function requireFreshBackup(ctx: ToolContext, env: Env, table: string, refs: string[]): void {
  const now = Date.now();
  const fresh = refs
    .map((ref) => findBackupByRef(ctx.config.home, ref))
    .find((b) => b !== undefined && b.env === env.name && b.table === table && now - Date.parse(b.created_at) < MAX_BACKUP_AGE_MS);
  if (!fresh) {
    throw new Error(`aucun backup_ref valide (< 30 min) pour la table « ${table} » sur « ${env.name} » ; lancez d'abord db_backup_table`);
  }
}

/** Résolution réelle d'un appel au pont : URL du dossier déployé pour l'environnement, point d'entrée selon l'action. */
export function createCallFn(config: Config): CallFn {
  return (env, action, payload, opts) => {
    const bridge = getBridge(config.home, env.name);
    if (!bridge) throw new Error(`pont non déployé pour « ${env.name} » ; lancez bridge_deploy d'abord`);
    const target = { bridgeUrl: bridgeUrl(env.siteUrl, bridge.dir, entryForAction(action)), secret: env.secret };
    return callBridge(target, action, payload, opts);
  };
}

/** `ToolContext` de production : appel réel au pont, transport réel (plan §5 phase 3). */
export function createToolContext(config: Config): ToolContext {
  return { config, call: createCallFn(config), openFs: (env) => openRemoteFs(env) };
}

type Outcome = { result: unknown; audit?: Partial<AuditInput>; isError?: boolean };

/**
 * Exécute un outil : résolution de l'environnement, mesure, journal d'audit (I9) dans tous les cas,
 * erreur renvoyée à l'agent sous forme de résultat `isError` plutôt que d'exception.
 */
export async function runTool(
  ctx: ToolContext,
  tool: string,
  envName: string,
  auditBase: Partial<AuditInput>,
  fn: (env: Env) => Promise<Outcome>,
): Promise<CallToolResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const env = resolveEnv(ctx, envName);
    const { result, audit, isError } = await fn(env);
    appendAudit(ctx.config.home, { env: envName, tool, ok: !isError, elapsed_ms: elapsed(), ...auditBase, ...audit });
    return { isError, content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendAudit(ctx.config.home, { env: envName, tool, ok: false, elapsed_ms: elapsed(), ...auditBase, error: message });
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}
