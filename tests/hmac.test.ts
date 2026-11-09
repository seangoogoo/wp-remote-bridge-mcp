import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { callBridge, sha256Hex, sign } from '../src/bridge/client.js';
import { BridgeError } from '../src/bridge/types.js';

const SECRET = 'ab'.repeat(32);

describe('sign', () => {
  it('matches an independent openssl computation of the protocol string', () => {
    // printf '1700000000\n<nonce>\n<sha256("p=abc")>' | openssl dgst -sha256 -hmac <secret>
    expect(sign(SECRET, 1700000000, '0'.repeat(32), 'p=abc'))
      .toBe('ec6fc41ac462868a78d3c9678237df57c2f41e4aa35492a2b36ada01deed1d5a');
  });
});

let server: Server | undefined;
afterEach(() => {
  if (!server) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  server = undefined;
  return promise;
});

type Handler = (req: IncomingMessage, body: string) => { status: number; body: string } | null;

async function startBridge(handler: Handler): Promise<string> {
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const out = handler(req, body);
      if (out === null) return; // ne répond jamais (délai)
      res.writeHead(out.status, { 'Content-Type': 'application/json' }).end(out.body);
    });
  });
  server = srv;
  const { promise, resolve } = Promise.withResolvers<void>();
  srv.listen(0, '127.0.0.1', resolve);
  await promise;
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/bridge.php`;
}

describe('callBridge', () => {
  it('sends a body and headers the bridge can verify and decode', async () => {
    let seen: { valid: boolean; payload: unknown } | undefined;
    const url = await startBridge((req, body) => {
      const ts = Number(req.headers['x-wrb-ts']);
      const nonce = String(req.headers['x-wrb-nonce']);
      const valid = sign(SECRET, ts, nonce, body) === req.headers['x-wrb-sig']
        && Math.abs(Date.now() / 1000 - ts) < 60 && /^[0-9a-f]{32}$/.test(nonce);
      const p = new URLSearchParams(body).get('p')!;
      seen = { valid, payload: JSON.parse(Buffer.from(p, 'base64').toString('utf8')) };
      return { status: 200, body: JSON.stringify({ ok: true, action: 'query.read', rows: [[1]], elapsed_ms: 1 }) };
    });
    const sql = "SELECT 'é;' FROM t WHERE a = ?";
    const res = await callBridge({ bridgeUrl: url, secret: SECRET }, 'query.read', { sql, params: [1] });
    expect(res.ok).toBe(true);
    expect(seen).toEqual({ valid: true, payload: { action: 'query.read', sql, params: [1] } });
  });

  it('does not let the payload override the signed action', async () => {
    let action: unknown;
    const url = await startBridge((_req, body) => {
      action = JSON.parse(Buffer.from(new URLSearchParams(body).get('p')!, 'base64').toString()).action;
      return { status: 200, body: '{"ok":true}' };
    });
    await callBridge({ bridgeUrl: url, secret: SECRET }, 'query.read', { action: 'query.write' });
    expect(action).toBe('query.read');
  });

  it.each([
    ['404 → disabled', { status: 404, body: '' }, 'disabled'],
    ['ok:false → bridge, with bridge message', { status: 200, body: '{"ok":false,"error":"instruction interdite"}' }, 'bridge'],
    ['500 JSON → http', { status: 500, body: '{"ok":false,"error":"boom"}' }, 'http'],
    ['200 non-JSON → decode', { status: 200, body: '<html>' }, 'decode'],
  ])('%s', async (_name, reply, kind) => {
    const url = await startBridge(() => reply);
    const err = await callBridge({ bridgeUrl: url, secret: SECRET }, 'ping').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).kind).toBe(kind);
    if (kind === 'bridge') expect((err as BridgeError).message).toBe('instruction interdite');
  });

  it('times out with kind timeout', async () => {
    const url = await startBridge(() => null);
    const err = await callBridge({ bridgeUrl: url, secret: SECRET }, 'ping', {}, { timeoutMs: 200 }).catch((e: unknown) => e);
    expect((err as BridgeError).kind).toBe('timeout');
  });

  it('never puts the secret on the wire', async () => {
    let wire = '';
    const url = await startBridge((req, body) => {
      wire = JSON.stringify(req.headers) + body;
      return { status: 200, body: '{"ok":true}' };
    });
    await callBridge({ bridgeUrl: url, secret: SECRET }, 'ping');
    expect(wire).not.toContain(SECRET);
    expect(wire).not.toContain(sha256Hex(SECRET));
  });
});
