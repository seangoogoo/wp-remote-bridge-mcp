import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { BridgeEntry } from './render.js';
import { BridgeError, type BridgeAction } from './types.js';

export const DEFAULT_TIMEOUT_MS = 30_000;

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Signature du protocole (plan §3) : HMAC-SHA256(secret, ts + "\n" + nonce + "\n" + sha256(corps)), en hexadécimal.
 * La clé est la chaîne hexadécimale du secret telle quelle (même convention que `hash_hmac()` côté PHP).
 */
export function sign(secret: string, ts: number, nonce: string, body: string): string {
  return createHmac('sha256', secret).update(`${ts}\n${nonce}\n${sha256Hex(body)}`).digest('hex');
}

/** Corps POST : JSON encodé en base64 dans le champ `p` (contournement des filtres mod_security, plan §3). */
export function encodeBody(action: BridgeAction, payload: Record<string, unknown>): string {
  const json = JSON.stringify({ ...payload, action });
  return 'p=' + encodeURIComponent(Buffer.from(json, 'utf8').toString('base64'));
}

export interface CallOptions {
  timeoutMs?: number;
  /** Pour les tests : horloge et nonce déterministes. */
  now?: () => number;
  nonce?: () => string;
}

/** Point d'entrée du pont pour une action : `wp.run` charge WordPress via `run.php` (I10), tout le reste va à `bridge.php`. */
export function entryForAction(action: BridgeAction): BridgeEntry {
  return action === 'wp.run' ? 'run' : 'bridge';
}

/** URL complète d'un point d'entrée, à partir de `siteUrl` et du dossier aléatoire déposé par `bridge_deploy`. */
export function bridgeUrl(siteUrl: string, dir: string, entry: BridgeEntry): string {
  return `${siteUrl.replace(/\/+$/, '')}/${dir}/${entry}.php`;
}

export interface BridgeTarget {
  bridgeUrl: string;
  secret: string;
}

export async function callBridge<T extends { ok: boolean; error?: string }>(
  env: BridgeTarget,
  action: BridgeAction,
  payload: Record<string, unknown> = {},
  opts: CallOptions = {},
): Promise<T> {
  const body = encodeBody(action, payload);
  const ts = Math.floor((opts.now ?? Date.now)() / 1000);
  const nonce = opts.nonce ? opts.nonce() : randomBytes(16).toString('hex');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetch(env.bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-WRB-Ts': String(ts),
        'X-WRB-Nonce': nonce,
        'X-WRB-Sig': sign(env.secret, ts, nonce, body),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new BridgeError('timeout', `pas de réponse du pont en ${timeoutMs} ms`);
    }
    throw new BridgeError('network', `pont injoignable : ${err instanceof Error ? err.message : String(err)}`);
  }

  if (res.status === 404) {
    throw new BridgeError('disabled', 'le pont répond 404 : absent, désactivé (kill switch) ou requête refusée', 404);
  }
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    throw new BridgeError(res.ok ? 'decode' : 'http', `réponse non JSON du pont (HTTP ${res.status})`, res.status);
  }
  if (!res.ok || !data.ok) {
    throw new BridgeError(res.ok ? 'bridge' : 'http', data.error ?? `HTTP ${res.status}`, res.status);
  }
  return data;
}
