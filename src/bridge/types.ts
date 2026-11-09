export type SqlAction =
  | 'ping'
  | 'schema.tables'
  | 'schema.describe'
  | 'schema.columns'
  | 'query.read'
  | 'query.explain'
  | 'query.write'
  | 'export.table'
  | 'option.get'
  | 'option.set'
  | 'data.search_replace';

export type BridgeAction = SqlAction | 'wp.run';

export interface SqlResponse {
  ok: boolean;
  action: SqlAction;
  columns?: string[];
  rows?: unknown[][];
  affected?: number;
  truncated?: boolean;
  elapsed_ms: number;
  warnings?: string[];
  error?: string;
  [extra: string]: unknown;
}

export interface RunResponse {
  ok: boolean;
  action: 'wp.run';
  output: string[];
  status: 'success' | 'error';
  elapsed_ms: number;
  error?: string;
}

export type BridgeErrorKind =
  /** 404 générique : pont absent, désactivé (kill switch) ou requête refusée. */
  | 'disabled'
  | 'timeout'
  | 'network'
  | 'http'
  | 'decode'
  /** Le pont a répondu `ok: false`. */
  | 'bridge';

export class BridgeError extends Error {
  constructor(readonly kind: BridgeErrorKind, message: string, readonly status?: number) {
    super(message);
    this.name = 'BridgeError';
  }
}
