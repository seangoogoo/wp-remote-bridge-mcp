# Repository Guidelines

## Project Overview
`wp-remote-bridge`: a local MCP server (Node/TypeScript, stdio transport) plus a PHP bridge that gives an AI agent (or any MCP client) controlled, audited, reversible access to a WordPress site hosted on shared hosting with **no SSH, no WP-CLI, no remote MySQL** (FTP/SFTP only, port 3306 closed). Two capabilities: guarded SQL and `wp_run` (equivalent of `wp eval-file`, with WordPress loaded).

## Architecture & Data Flow
```
Agent ──stdio──▶ MCP server (TS: zod tools, client-side SQL hint, HMAC signing, JSONL audit)
                   ├─ HTTPS signed POST ─▶ <webRoot>/<random-path>/bridge.php (SQL, PDO localhost, no WordPress)
                   │                       <webRoot>/<random-path>/run.php    (wp_run, loads wp-load.php)
                   └─ SFTP/FTP(S) ─▶ deploy/enable/disable/remove bridge; upload scripts to <privateRoot>/wrb/scripts/
```
- Protocol: single `POST`, JSON body base64-encoded in field `p` (to avoid mod_security false positives on raw SQL/PHP in a POST body). Headers `X-WRB-Ts` (epoch seconds), `X-WRB-Nonce` (128-bit random), `X-WRB-Sig = HMAC-SHA256(secret, ts\nnonce\nsha256(body))`. The bridge rejects if clock skew > 60 s, the nonce was already seen (file-based store outside the web root, purged after 120 s), or `hash_equals` fails.
- Kill switch: the bridge answers only if `<privateRoot>/wrb/enabled-until` holds a future timestamp; otherwise a bare `404` (no body — no oracle for an attacker). Default activation window 2 h, max 8 h.
- Closed SQL action list: `ping`, `schema.tables`, `schema.describe`, `query.read`, `query.explain`, `query.write`, `export.table`; plus `wp.run` on the second entry point.
- `wp.run`: verifies the script's SHA-256 (signed in the request) against the file already uploaded to `wrb/scripts/`, refuses unless the environment's baked-in policy has `allowRun`, applies `defines` then `wp_set_current_user`, installs a `WP_CLI` shim (`log/warning/success/error`; `runcommand` throws — no nested WP-CLI subcommands), passes positional `$args`, captures output.
- Credentials never come from the client: per-site `dbCredentials.mode` is `wp-config` (parses `wp-config.php` as text, no execution, literal `define()` values only) or `include` (a secrets file outside the web root, exposing constants/env vars — preferred when the site already has one).

## Security Invariants (never violate)
- **I1 Read-only by default.** Every SQL call goes through `query.read` unless `query.write` is explicitly requested. `query.read` runs inside `START TRANSACTION READ ONLY` followed by `ROLLBACK` — enforced by the database engine, not just the parser.
- **I2 One statement per call.** PDO is configured with `PDO::MYSQL_ATTR_MULTI_STATEMENTS => false` and `ATTR_EMULATE_PREPARES => false`. Both client and bridge reject any input containing a `;` outside a string or comment.
- **I3 SQL classification lives only in the PHP bridge, and it is the only authority.** The client may do a cosmetic classification for agent ergonomics, but the bridge never trusts it. No duplicated keyword table between the two languages.
- **I4 Hard blacklist** (rejected in every mode): `DROP DATABASE`, `CREATE USER`, `GRANT`, `REVOKE`, `SET GLOBAL`, `INTO OUTFILE`, `INTO DUMPFILE`, `LOAD DATA`, `LOAD_FILE(`, `SHUTDOWN`, `KILL`, `INSTALL PLUGIN`, `CALL`, `PREPARE`, `HANDLER`, `LOCK TABLES`.
- **I5 Bounds.** At most 1000 rows and 2 MB of response (`truncated: true` beyond that); a 15 s statement timeout (`max_execution_time` / MariaDB `max_statement_time`, depending on engine).
- **I6 Per-environment policy, enforced by both client and bridge.** Each environment in `envs.json` declares `allowWrite` (SQL writes) and `allowRun` (`wp_run`), both `false` by default. The policy is baked into the bridge file at deploy time (`bridge_deploy`); the bridge enforces it itself, never trusting the request — even with a valid HMAC secret, a closed environment cannot be written to or run a script on. Changing the policy requires redeploying. SQL writes also require `confirm` equal to the environment name (plus I7); `wp_run` requires `confirm`. The tool has **no notion of "production"**: closing an environment is a policy choice expressed in its config, never hard-coded.
- **I7 Backup before write.** `db_execute` requires a `backup_ref` produced by `db_backup_table` on every table touched, less than 30 minutes old, or it refuses.
- **I8 No secrets in output.** Neither the bridge nor the MCP server ever writes a credential, password, HMAC secret, or secrets-file content into responses, logs, or error messages. PDO errors and `wp_run` script output are sanitized before being returned.
- **I9 Logging.** Every call is logged on the bridge side (`<privateRoot>/wrb/logs/wrb.log`, outside the web root) and on the client side (`~/.wp-remote-bridge/audit.jsonl`): timestamp, environment, action, SHA-256 of the SQL or script, SQL truncated to 500 characters (or script name + args for `wp_run`), duration, rows/affected or status.
- **I10 Minimal footprint.** Two dependency-free PHP entry points: the SQL bridge (never loads `wp-load.php`) and the `wp_run` core (loads `wp-load.php`, the only one allowed to). Both target the host's actual PHP version (PHP ≥ 8.1).

## Key Directories
- `src/` — `index.ts` (bootstraps `McpServer` + `StdioServerTransport`), `config.ts` (zod schema for `envs.json`), `audit.ts`, `bridge/client.ts` (HMAC signing, 30 s timeout, typed errors), `bridge/render.ts` (bakes `WRB_CONFIG` into a self-contained PHP file), `transport/` (`RemoteFs { put, get, delete, exists, mkdir }`: `ftp.ts` via `basic-ftp`, `sftp.ts` via `ssh2-sftp-client`, `local.ts` for tests), `tools/` (one file per tool group), `server.ts` (tool registration), `state.ts` (local state: bridge paths, known scripts, backups).
- `bridge/` — `core.php` (shared kernel, concatenated into each entry point), `bridge.php` (SQL entry point), `run.php` (`wp_run` entry point), `htaccess` (disables indexing, only `POST` allowed on the bridge files).
- `scripts/gen-secret.ts` — 32-byte hex HMAC secret generator.
- `tests/` — vitest TS tests, `tests/helpers/bridge-harness.ts` (renders the bridge into a temp hosting layout, `php -S`, signed calls), `tests/fixtures/sql-cases.json` (`{ sql, expected: read|write|forbidden }` corpus).

## Development Commands
```bash
npm install
npm run build      # tsc → dist/
npm run lint       # tsc --noEmit
npm test           # vitest; PHP integration tests need local PHP + MySQL/MariaDB
npm run dev        # tsx src/index.ts
npm run gen-secret # 64-hex HMAC secret for WRB_SECRET_<ENV>
# Inspector does not inherit the shell env: pass it with -e
npx @modelcontextprotocol/inspector --cli -e WRB_ENVS=/tmp/envs.json -e WRB_HOME=/tmp/wrb-home \
  -e WRB_SECRET_LOCAL=<hex> node dist/index.js --method tools/list
```
Env var names: `WRB_SECRET_<ENV>` with the env key uppercased, `-` → `_` (`site-staging` → `WRB_SECRET_SITE_STAGING`); same mangling for `WRB_FTP_USER_<ENV>` / `WRB_FTP_PASSWORD_<ENV>`.

## Implementation Patterns
- Every tool handler goes through `runTool()` (`src/tools/common.ts`): resolves the environment, audits success and failure, returns `isError` results instead of throwing.
- Bridge calls go through `ctx.call` (`callBridge` in `src/bridge/client.ts`); errors are `BridgeError` with `kind` (`disabled` = 404, `timeout`, `network`, `http`, `decode`, `bridge`).
- The bridge URL is never configured by hand: `envs.json` has `siteUrl`; the random bridge directory lives in `state.json` (`bridges[env]`), resolved by the `CallFn` in `ToolContext` (`createToolContext`, `src/tools/common.ts`). Tests inject `call` and `openFs`.
- `src/server.ts` builds the `McpServer` with no side effects; tests exercise it with a fake `ctx.call` over `InMemoryTransport`. `src/index.ts` only bootstraps.
- Local state (`src/state.ts`): `<home>/state.json` (backups for I7, uploaded scripts + SHA-256 for `wp_run`), atomic writes.
- The PHP bridge is `bridge/core.php` + an entry point (`bridge.php` | `run.php`), rendered into one self-contained file with a baked `WRB_CONFIG` by `renderBridge()` (`src/bridge/render.ts`). Auth failures and a disabled bridge → bare 404 (reason only in `wrb/logs/wrb.log`); authenticated refusals → 400 `{ok:false,error}`. SQL classification lives only in `bridge.php` (`wrb_classify_sql`).
- PHP integration tests use `tests/helpers/bridge-harness.ts` (temp hosting layout + `php -S` + local MariaDB db/user `wrb_test`/`wrb_test_pw`); prove refusals with `countQueriesWith()` (reads MySQL's `general_log`) or by asserting no row/state change.

## Code Conventions & Common Patterns
- ESM (`"type": "module"`), TypeScript, zod-validated tool inputs and config.
- Naming is **generic**: prefixes `WRB_` (env vars/constants), `X-WRB-*` (headers), tools `bridge_*`, `db_*`, `wp_*`. Never put a real site name, path, or secret in code/identifiers; site facts live only in a local, gitignored `envs.json` — `envs.example.json` only ever holds illustrative placeholders.
- Remote file writes are atomic: upload as `.tmp`, then `rename`.
- Destructive tools take `confirm` = environment name. Bridge errors are sanitized before being returned.
- `wp_run` scripts batch themselves: positional `<label> [offset] [limit]` (no named flags, since `wp eval-file`/`wp_run` pass everything through `$args`), report processed count and next offset, must be idempotent (rerun = no duplicates).
- Identifiers (table/column names) accepted from the client are validated with `/^[A-Za-z0-9_]+$/` and always backtick-quoted; values are always bound parameters. No raw, unvalidated SQL identifiers from the client in any action.

## Important Files
- `envs.example.json` — committed, no secrets, illustrative environments only. `envs.json`, `.envrc`, `.env` are local and gitignored — never force-add a real one.
- Local state: `~/.wp-remote-bridge/state.json` (random bridge path per env, uploaded scripts), `~/.wp-remote-bridge/audit.jsonl` (client-side audit log, I9).

## Runtime/Tooling Preferences
- Node ≥ 20, npm. Deps: `@modelcontextprotocol/sdk`, `zod`, `basic-ftp`, `ssh2-sftp-client`; dev: `typescript`, `tsx`, `vitest`, `@types/node`.
- PHP bridge: no external dependencies, PHP ≥ 8.1 compatible (target the actual server's PHP version).
- Secrets via `.envrc` (direnv) or any shell env: `WRB_SECRET_<ENV>`, `WRB_FTP_USER_<ENV>`/`WRB_FTP_PASSWORD_<ENV>`; `WRB_ENVS` points to `envs.json`.

## Testing & QA
- `npm test` runs the full vitest suite. PHP bridge integration tests additionally need a local PHP binary and a local MySQL/MariaDB instance with a `wrb_test` database/user (`wrb_test`/`wrb_test_pw`, see `tests/helpers/bridge-harness.ts`); they're skipped automatically when those aren't available.
- Negative cases (bad signature, stale timestamp, replayed nonce, disabled bridge, multi-statement SQL, `INTO OUTFILE`, a write attempted via the read action, oversized response, bad script hash, `allowWrite`/`allowRun` false) must prove **no execution happened** — via MySQL's `general_log` for SQL, or the absence of any file/state change for `wp_run` and writes.
- When adding a bridge action, a tool, or a client-side classification rule: update the SQL/action corpus or add tool-level tests alongside the code change, following the existing test files' conventions.

## Agent Rules
- Never perform a write, a `wp_run`, or a bridge deploy/enable against a real remote environment without the operator's explicit instruction for that specific action.
- Never commit a real secret, `.env`, `.envrc`, or `envs.json` (only `envs.example.json`, with no secrets, is versioned).
- Do not attempt to bypass a mod_security rule or hosting restriction beyond the base64 body encoding already in place.
- No `git push` unless explicitly asked.
