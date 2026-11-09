import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encodeBody, sign } from '../src/bridge/client.js';
import { countQueriesWith, hasPhpAndDb, sql, startHarness, TEST_DB, type Harness } from './helpers/bridge-harness.js';

interface SqlCase {
  sql: string;
  expected: 'read' | 'write' | 'forbidden';
}

const CASES = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/sql-cases.json', import.meta.url)), 'utf8'),
) as SqlCase[];

function marker(label: string): string {
  return `sqlbridge_${label}_${randomBytes(4).toString('hex')}`;
}

describe.skipIf(!hasPhpAndDb())('bridge.php', () => {
  let h: Harness;

  beforeAll(async () => {
    sql('DROP TABLE IF EXISTS sqlbridge_fixture');
    sql('CREATE TABLE sqlbridge_fixture (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(100) NOT NULL)');
    sql("INSERT INTO sqlbridge_fixture (label) VALUES ('a'), ('b'), ('c')");

    sql('DROP TABLE IF EXISTS sqlbridge_big');
    sql('CREATE TABLE sqlbridge_big (id INT PRIMARY KEY AUTO_INCREMENT, blob_data TEXT NOT NULL)');
    const chunk = 'x'.repeat(60000);
    for (let batch = 0; batch < 8; batch++) {
      const values = Array.from({ length: 5 }, () => `('${chunk}')`).join(',');
      sql(`INSERT INTO sqlbridge_big (blob_data) VALUES ${values}`);
    }

    h = await startHarness({ allowWrite: true, allowRun: false });
  });

  afterAll(async () => {
    await h.stop();
    sql('DROP TABLE IF EXISTS sqlbridge_fixture');
    sql('DROP TABLE IF EXISTS sqlbridge_big');
  });

  // ---- Chemins heureux --------------------------------------------------------------------

  test('ping', async () => {
    const { status, json } = await h.call('bridge', 'ping', {});
    expect(status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(['MariaDB', 'MySQL']).toContain(json?.db_engine);
    expect(json?.policy).toEqual({ allow_write: true, allow_run: false });
    expect(typeof json?.enabled_until).toBe('number');
  });

  test('schema.tables', async () => {
    const { json } = await h.call('bridge', 'schema.tables', { like: 'sqlbridge_fixture' });
    expect(json?.ok).toBe(true);
    expect(json?.columns).toEqual(['name', 'engine', 'rows', 'data_bytes', 'index_bytes']);
    const rows = json?.rows as unknown[][];
    expect(rows.some((r) => r[0] === 'sqlbridge_fixture')).toBe(true);
  });

  test('schema.describe', async () => {
    const { json } = await h.call('bridge', 'schema.describe', { table: 'sqlbridge_fixture' });
    expect(json?.ok).toBe(true);
    expect(json?.columns).toEqual(expect.arrayContaining(['Field', 'Type']));
    expect((json?.rows as unknown[][]).length).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(json?.indexes)).toBe(true);
    expect(json?.create).toMatch(/CREATE TABLE/i);
  });

  test('schema.columns', async () => {
    const { json } = await h.call('bridge', 'schema.columns', { like: 'sqlbridge_fixture' });
    expect(json?.ok).toBe(true);
    expect(json?.columns).toEqual(['table', 'column', 'type', 'nullable', 'key']);
    const rows = json?.rows as unknown[][];
    expect(rows.length).toBe(2);
    const id = rows.find((r) => r[1] === 'id');
    expect(id?.[0]).toBe('sqlbridge_fixture');
    expect(String(id?.[2])).toMatch(/^int/i);
    expect(id?.[3]).toBe('NO');
    expect(id?.[4]).toBe('PRI');
    const label = rows.find((r) => r[1] === 'label');
    expect(label?.[3]).toBe('NO');
    expect(json?.truncated).toBe(false);
  });

  test('query.read happy path', async () => {
    const { json } = await h.call('bridge', 'query.read', {
      sql: 'SELECT id, label FROM sqlbridge_fixture ORDER BY id',
      limit: 10,
    });
    expect(json?.ok).toBe(true);
    expect(json?.rows).toEqual([
      [1, 'a'],
      [2, 'b'],
      [3, 'c'],
    ]);
    expect(json?.truncated).toBe(false);
  });

  test('query.explain happy path', async () => {
    const { json } = await h.call('bridge', 'query.explain', { sql: 'SELECT * FROM sqlbridge_fixture' });
    expect(json?.ok).toBe(true);
    expect(json?.plan).toBeTruthy();
  });

  test('export.table happy path', async () => {
    const { json } = await h.call('bridge', 'export.table', { table: 'sqlbridge_fixture', offset: 0, limit: 10 });
    expect(json?.ok).toBe(true);
    expect(json?.create).toMatch(/CREATE TABLE/i);
    expect(json?.next_offset).toBeNull();
    const rows = json?.rows as unknown[][];
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      for (const v of row) expect(v === null || typeof v === 'string').toBe(true);
    }
  });

  test('query.read truncates responses over 2MB', async () => {
    const { json } = await h.call('bridge', 'query.read', {
      sql: 'SELECT id, blob_data FROM sqlbridge_big ORDER BY id',
    });
    expect(json?.ok).toBe(true);
    expect(json?.truncated).toBe(true);
    const rows = json?.rows as unknown[][];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40);
  });

  test('query.write dry_run leaves data unchanged', async () => {
    const before = sql('SELECT COUNT(*) FROM sqlbridge_fixture').trim();
    const { json } = await h.call('bridge', 'query.write', {
      sql: "INSERT INTO sqlbridge_fixture (label) VALUES ('dry')",
      dry_run: true,
      confirm: 'test',
    });
    expect(json?.ok).toBe(true);
    expect(json?.affected).toBe(1);
    expect(json?.dry_run).toBe(true);
    expect(sql('SELECT COUNT(*) FROM sqlbridge_fixture').trim()).toBe(before);
  });

  test('query.write real write commits', async () => {
    const before = Number(sql('SELECT COUNT(*) FROM sqlbridge_fixture').trim());
    const { json } = await h.call('bridge', 'query.write', {
      sql: "INSERT INTO sqlbridge_fixture (label) VALUES ('committed')",
      dry_run: false,
      confirm: 'test',
    });
    expect(json?.ok).toBe(true);
    expect(json?.affected).toBe(1);
    expect(json?.dry_run).toBe(false);
    expect(Number(sql('SELECT COUNT(*) FROM sqlbridge_fixture').trim())).toBe(before + 1);
  });

  test('bridge.php rejects wp.run', async () => {
    const { status, json } = await h.call('bridge', 'wp.run', { script: 'x.php' });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(json?.error).toMatch(/action inconnue/);
  });

  // ---- Négatifs : preuve que rien n'atteint MySQL --------------------------------------------

  test('bad signature is refused, no execution', async () => {
    const m = marker('sig');
    let status = 0;
    const n = await countQueriesWith(m, async () => {
      const res = await h.raw('bridge', { body: encodeBody('query.read', { sql: `SELECT '${m}'` }), sig: '0'.repeat(64) });
      status = res.status;
    });
    expect(status).toBe(404);
    expect(n).toBe(0);
  });

  test('stale timestamp (>60s) is refused, no execution', async () => {
    const m = marker('ts');
    const body = encodeBody('query.read', { sql: `SELECT '${m}'` });
    const ts = Math.floor(Date.now() / 1000) - 1000;
    const nonce = randomBytes(16).toString('hex');
    const sig = sign(h.secret, ts, nonce, body);
    let status = 0;
    const n = await countQueriesWith(m, async () => {
      const res = await h.raw('bridge', { body, ts, nonce, sig });
      status = res.status;
    });
    expect(status).toBe(404);
    expect(n).toBe(0);
  });

  test('replayed nonce is refused on second use', async () => {
    const m = marker('nonce');
    const body = encodeBody('query.read', { sql: `SELECT '${m}'` });
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString('hex');
    const sig = sign(h.secret, ts, nonce, body);
    const first = await h.raw('bridge', { body, ts, nonce, sig });
    expect(first.status).toBe(200);
    let status = 0;
    const n = await countQueriesWith(m, async () => {
      const res = await h.raw('bridge', { body, ts, nonce, sig });
      status = res.status;
    });
    expect(status).toBe(404);
    expect(n).toBe(0);
  });

  test('disabled bridge (no enabled-until) returns 404', async () => {
    const h2 = await startHarness({ enabled: false });
    try {
      const { status } = await h2.call('bridge', 'ping', {});
      expect(status).toBe(404);
    } finally {
      await h2.stop();
    }
  });

  test('expired enabled-until returns 404', async () => {
    const h2 = await startHarness({});
    try {
      h2.setEnabled(Math.floor(Date.now() / 1000) - 10);
      const { status } = await h2.call('bridge', 'ping', {});
      expect(status).toBe(404);
    } finally {
      await h2.stop();
    }
  });

  test('two statements refused, no execution', async () => {
    const m = marker('multi');
    const n = await countQueriesWith(m, async () => {
      const { status, json } = await h.call('bridge', 'query.read', { sql: `SELECT '${m}'; SELECT 2` });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
      expect(String(json?.error)).toMatch(/interdite/);
    });
    expect(n).toBe(0);
  });

  test('INTO OUTFILE refused, no execution', async () => {
    const m = marker('outfile');
    const n = await countQueriesWith(m, async () => {
      const { status, json } = await h.call('bridge', 'query.read', {
        sql: `SELECT '${m}' INTO OUTFILE '/tmp/${m}.csv'`,
      });
      expect(status).toBe(400);
      expect(String(json?.error)).toMatch(/interdite/);
    });
    expect(n).toBe(0);
  });

  test('UPDATE via query.read refused, no execution', async () => {
    const m = marker('update');
    const n = await countQueriesWith(m, async () => {
      const { status, json } = await h.call('bridge', 'query.read', {
        sql: `UPDATE sqlbridge_fixture SET label = '${m}' WHERE id = 1`,
      });
      expect(status).toBe(400);
      expect(String(json?.error)).toMatch(/écriture refusée/);
    });
    expect(n).toBe(0);
  });

  test('query.write refused when allowWrite is false, no execution', async () => {
    const h2 = await startHarness({ allowWrite: false });
    try {
      const m = marker('allow');
      const n = await countQueriesWith(m, async () => {
        const { status, json } = await h2.call('bridge', 'query.write', {
          sql: `INSERT INTO sqlbridge_fixture (label) VALUES ('${m}')`,
          dry_run: false,
          confirm: 'test',
        });
        expect(status).toBe(400);
        expect(json?.ok).toBe(false);
      });
      expect(n).toBe(0);
    } finally {
      await h2.stop();
    }
  });

  test('query.write refused with wrong confirm, no execution', async () => {
    const m = marker('confirm');
    const n = await countQueriesWith(m, async () => {
      const { status, json } = await h.call('bridge', 'query.write', {
        sql: `INSERT INTO sqlbridge_fixture (label) VALUES ('${m}')`,
        dry_run: false,
        confirm: 'wrong-env',
      });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
    });
    expect(n).toBe(0);
  });

  test('query.write dry_run refused on a non-InnoDB table, no execution', async () => {
    sql('DROP TABLE IF EXISTS sqlbridge_myisam');
    sql('CREATE TABLE sqlbridge_myisam (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(100) NOT NULL) ENGINE=MyISAM');
    try {
      const m = marker('myisam');
      const n = await countQueriesWith(m, async () => {
        const { status, json } = await h.call('bridge', 'query.write', {
          sql: `INSERT INTO \`sqlbridge_myisam\` (label) VALUES ('${m}')`,
          dry_run: true,
          confirm: 'test',
        });
        expect(status).toBe(400);
        expect(String(json?.error)).toContain('sqlbridge_myisam');
      });
      expect(n).toBe(0);
      expect(sql('SELECT COUNT(*) FROM sqlbridge_myisam').trim()).toBe('0');
    } finally {
      sql('DROP TABLE IF EXISTS sqlbridge_myisam');
    }
  });

  test('wrb.log never contains the DB password', () => {
    const raw = JSON.stringify(h.logLines());
    expect(raw).not.toContain(TEST_DB.password);
  });

  // ---- Corpus de classification (I3), rejoué contre le vrai pont -----------------------------

  describe('classification corpus', () => {
    for (const { sql: caseSql, expected } of CASES) {
      test(`${expected}: ${JSON.stringify(caseSql).slice(0, 70)}`, async () => {
        if (expected === 'forbidden') {
          const { json } = await h.call('bridge', 'query.read', { sql: caseSql, limit: 5 });
          expect(json?.ok).toBe(false);
          expect(String(json?.error)).toMatch(/interdite/);
        } else if (expected === 'write') {
          const { json } = await h.call('bridge', 'query.write', { sql: caseSql, dry_run: true, confirm: 'test' });
          if (json?.ok === false) {
            expect(String(json?.error)).not.toMatch(/interdite/);
            expect(String(json?.error)).not.toMatch(/exige une instruction d'écriture/);
          }
        } else {
          const { json } = await h.call('bridge', 'query.read', { sql: caseSql, limit: 5 });
          if (json?.ok === false) {
            expect(String(json?.error)).not.toMatch(/interdite/);
            expect(String(json?.error)).not.toMatch(/écriture refusée/);
          }
        }
      });
    }
  });
});
