import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from './bridge/client.js';

export const SQL_LOG_MAX = 500;

export interface AuditInput {
  env: string;
  /** Nom de l'outil MCP appelé. */
  tool: string;
  ok: boolean;
  elapsed_ms: number;
  sql?: string;
  script?: string;
  args?: string[];
  rows?: number;
  affected?: number;
  status?: string;
  error?: string;
}

/** Ligne du journal (I9) : le SQL est tronqué et accompagné de son empreinte complète. */
export function auditLine(input: AuditInput, now: Date = new Date()): string {
  const { sql, ...rest } = input;
  const entry: Record<string, unknown> = { ts: now.toISOString(), ...rest };
  if (sql !== undefined) {
    entry.sql_sha256 = sha256Hex(sql);
    entry.sql = sql.length > SQL_LOG_MAX ? sql.slice(0, SQL_LOG_MAX) + '…' : sql;
  }
  return JSON.stringify(entry) + '\n';
}

export function appendAudit(home: string, input: AuditInput): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  appendFileSync(join(home, 'audit.jsonl'), auditLine(input), { mode: 0o600 });
}
