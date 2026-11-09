import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { countQueriesWith, hasPhpAndDb, sql, startHarness, type Harness } from './helpers/bridge-harness.js';

const SEARCH = 'OLDVAL';
const REPLACE = 'A_MUCH_LONGER_REPLACEMENT_VALUE';

/** Évalue une expression PHP constante et renvoie sa sortie texte (construit des valeurs sérialisées correctes). */
function phpEval(expr: string): string {
  return execFileSync('php', ['-r', `echo ${expr};`], { encoding: 'utf8' });
}

/** Désérialise des octets reçus via stdin (aucun risque d'échappement) et renvoie var_export(). */
function phpDecode(raw: string): string {
  return execFileSync(
    'php',
    ['-r', 'echo var_export(unserialize(stream_get_contents(STDIN), ["allowed_classes" => false]), true);'],
    { input: raw, encoding: 'utf8' },
  );
}

/** Même désérialisation, mais pour une valeur doublement sérialisée (clé "x" contient une chaîne sérialisée). */
function phpDecodeDoubleX(raw: string): string {
  return execFileSync(
    'php',
    [
      '-r',
      'echo var_export(unserialize(unserialize(stream_get_contents(STDIN), ["allowed_classes" => false])["x"], ["allowed_classes" => false]), true);',
    ],
    { input: raw, encoding: 'utf8' },
  );
}

/** Échappement façon mysql_real_escape_string, comme src/tools/backup.ts. */
function sqlLiteral(value: string): string {
  const escaped = value.replace(/[\0\n\r\x1a\\']/g, (ch) => {
    switch (ch) {
      case '\0': return '\\0';
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\x1a': return '\\Z';
      case '\\': return '\\\\';
      case '\'': return '\\\'';
      default: return ch;
    }
  });
  return `'${escaped}'`;
}

describe.skipIf(!hasPhpAndDb())('bridge.php data.search_replace', () => {
  let h: Harness;
  let h2: Harness;

  const suffix = randomBytes(4).toString('hex');
  const table = `srbridge_values_${suffix}`;
  const nopkTable = `srbridge_nopk_${suffix}`;
  const batchTable = `srbridge_batch_${suffix}`;
  const forUpdateTable = `srbridge_forupdate_${suffix}`;
  const myisamTable = `srbridge_myisam_${suffix}`;
  const renormTable = `srbridge_renorm_${suffix}`;

  const serializedArray = phpEval(`serialize(['a' => 'has ${SEARCH} here', 'b' => 2])`);
  const doubleSerialized = phpEval(`serialize(['x' => serialize(['y' => 'nested ${SEARCH} value'])])`);
  const serializedObject = phpEval(`serialize((object) ['foo' => '${SEARCH}'])`);
  const invalidSerialized = `s:50:"${SEARCH}";`; // longueur déclarée fausse : is_serialized() passe, unserialize() échoue
  // Valeur sérialisée avec une précision de double obsolète (ancien serialize_precision) : $search
  // n'apparaît que dans les chiffres du flottant (jamais une chaîne PHP), donc aucun str_replace réel
  // n'a lieu, mais serialize() reformate le double avec la précision courante → octets différents sans
  // remplacement effectif (P3 : ne doit pas être compté/réécrit).
  const renormRaw = 'a:1:{s:1:"a";d:0.10000000000000001;}';

  beforeAll(async () => {
    sql(`DROP TABLE IF EXISTS \`${table}\``);
    sql(`CREATE TABLE \`${table}\` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(255) NOT NULL, meta TEXT, extra TEXT)`);
    sql(`INSERT INTO \`${table}\` (label, meta, extra) VALUES
      ('hello ${SEARCH} world', NULL, NULL),
      ('untouched', ${sqlLiteral(serializedArray)}, NULL),
      ('untouched', NULL, ${sqlLiteral(doubleSerialized)}),
      ('untouched', ${sqlLiteral(serializedObject)}, NULL),
      ('untouched', NULL, ${sqlLiteral(invalidSerialized)})`);

    sql(`DROP TABLE IF EXISTS \`${nopkTable}\``);
    sql(`CREATE TABLE \`${nopkTable}\` (a INT NOT NULL, b INT NOT NULL, label VARCHAR(50), PRIMARY KEY (a, b))`);
    sql(`INSERT INTO \`${nopkTable}\` (a, b, label) VALUES (1, 1, '${SEARCH} here')`);

    sql(`DROP TABLE IF EXISTS \`${batchTable}\``);
    sql(`CREATE TABLE \`${batchTable}\` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(50) NOT NULL)`);
    const rows = Array.from({ length: 12 }, (_, i) => `('row ${i} has ${SEARCH}')`).join(',');
    sql(`INSERT INTO \`${batchTable}\` (label) VALUES ${rows}`);
    sql(`DROP TABLE IF EXISTS \`${forUpdateTable}\``);
    sql(`CREATE TABLE \`${forUpdateTable}\` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(50) NOT NULL) ENGINE=InnoDB`);
    sql(`INSERT INTO \`${forUpdateTable}\` (label) VALUES ('has ${SEARCH} here')`);

    sql(`DROP TABLE IF EXISTS \`${myisamTable}\``);
    sql(`CREATE TABLE \`${myisamTable}\` (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(50) NOT NULL) ENGINE=MyISAM`);
    sql(`INSERT INTO \`${myisamTable}\` (label) VALUES ('has ${SEARCH} here')`);

    sql(`DROP TABLE IF EXISTS \`${renormTable}\``);
    sql(`CREATE TABLE \`${renormTable}\` (id INT PRIMARY KEY AUTO_INCREMENT, label TEXT NOT NULL) ENGINE=InnoDB`);
    sql(`INSERT INTO \`${renormTable}\` (label) VALUES (${sqlLiteral(renormRaw)})`);

    h = await startHarness({ allowWrite: true, allowRun: false });
    h2 = await startHarness({ allowWrite: false, allowRun: false });
  });

  afterAll(async () => {
    await h.stop();
    await h2.stop();
    sql(`DROP TABLE IF EXISTS \`${table}\``);
    sql(`DROP TABLE IF EXISTS \`${nopkTable}\``);
    sql(`DROP TABLE IF EXISTS \`${batchTable}\``);
    sql(`DROP TABLE IF EXISTS \`${forUpdateTable}\``);
    sql(`DROP TABLE IF EXISTS \`${myisamTable}\``);
    sql(`DROP TABLE IF EXISTS \`${renormTable}\``);
  });

  test('dry_run : aperçu (remplacement simple, sérialisé, double sérialisé ; objet et invalide ignorés)', async () => {
    const { status, json } = await h.call('bridge', 'data.search_replace', {
      table, search: SEARCH, replace: REPLACE, dry_run: true,
    });
    expect(status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.rows_scanned).toBe(5);
    expect(json?.rows_changed).toBe(3);
    expect(json?.cells_changed).toBe(3);
    expect(json?.replacements).toBe(3);
    expect(json?.skipped_serialized_objects).toBe(1);
    expect(json?.skipped_invalid_serialized).toBe(1);
    expect(json?.dry_run).toBe(true);
    expect(json?.affected).toBe(3);
    expect(json?.next_after).toBeNull();
  });

  test('dry_run ne modifie rien, même quand allowWrite est faux', async () => {
    const before = sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`);
    const { json } = await h2.call('bridge', 'data.search_replace', {
      table, search: SEARCH, replace: REPLACE, dry_run: true,
    });
    expect(json?.ok).toBe(true);
    expect(sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`)).toBe(before);
  });

  test('exécution réelle refusée si allowWrite est faux, aucun UPDATE au journal', async () => {
    const before = sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`);
    const n = await countQueriesWith(`UPDATE \`${table}\``, async () => {
      const { status, json } = await h2.call('bridge', 'data.search_replace', {
        table, search: SEARCH, replace: REPLACE, dry_run: false, confirm: 'test',
      });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
    });
    expect(n).toBe(0);
    expect(sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`)).toBe(before);
  });

  test('exécution réelle refusée avec un confirm invalide, aucun UPDATE au journal', async () => {
    const before = sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`);
    const n = await countQueriesWith(`UPDATE \`${table}\``, async () => {
      const { status, json } = await h.call('bridge', 'data.search_replace', {
        table, search: SEARCH, replace: REPLACE, dry_run: false, confirm: 'wrong-env',
      });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
    });
    expect(n).toBe(0);
    expect(sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`)).toBe(before);
  });

  test('table sans clé primaire à colonne unique refusée', async () => {
    const { status, json } = await h.call('bridge', 'data.search_replace', {
      table: nopkTable, search: SEARCH, replace: REPLACE, dry_run: true,
    });
    expect(status).toBe(400);
    expect(json?.ok).toBe(false);
    expect(String(json?.error)).toMatch(/clé primaire/);
  });

  test('pagination : next_after enchaîne les lots jusqu\'à épuisement', async () => {
    let after: string | number | null = null;
    let totalScanned = 0;
    let calls = 0;
    for (;;) {
      const payload: Record<string, unknown> = { table: batchTable, search: SEARCH, replace: REPLACE, dry_run: true, limit: 5 };
      if (after !== null) payload.after = after;
      const { json } = await h.call('bridge', 'data.search_replace', payload);
      expect(json?.ok).toBe(true);
      totalScanned += json?.rows_scanned as number;
      calls++;
      expect(calls).toBeLessThan(10);
      after = (json?.next_after as string | number | null) ?? null;
      if (after !== null) expect(typeof after).toBe('string');
      if (after === null) break;
    }
    expect(totalScanned).toBe(12);
    expect(calls).toBe(3);
  });

  test('exécution réelle : remplace et re-sérialise correctement, puis idempotente au second passage', async () => {
    const { json: first } = await h.call('bridge', 'data.search_replace', {
      table, search: SEARCH, replace: REPLACE, dry_run: false, confirm: 'test',
    });
    expect(first?.ok).toBe(true);
    expect(first?.rows_changed).toBe(3);
    expect(first?.cells_changed).toBe(3);
    expect(first?.dry_run).toBe(false);
    expect(first?.affected).toBe(3);

    const rows = sql(`SELECT label, meta, extra FROM \`${table}\` ORDER BY id`).replace(/\n$/, '').split('\n').map((l) => l.split('\t'));

    // Ligne 1 : remplacement simple dans label.
    expect(rows[0]?.[0]).toBe(`hello ${REPLACE} world`);

    // Ligne 2 : tableau sérialisé, longueur s:N recalculée ; vérifiée par un vrai round-trip unserialize().
    const metaRaw = rows[1]?.[1] ?? '';
    expect(metaRaw).not.toBe(serializedArray);
    expect(phpDecode(metaRaw)).toContain(`'a' => 'has ${REPLACE} here'`);

    // Ligne 3 : double sérialisation (WordPress), les deux niveaux sont recalculés.
    const extraRaw = rows[2]?.[2] ?? '';
    expect(extraRaw).not.toBe(doubleSerialized);
    expect(phpDecodeDoubleX(extraRaw)).toContain(`'y' => 'nested ${REPLACE} value'`);

    // Ligne 4 : objet sérialisé, cellule ignorée (non réinscriptible), toujours la valeur d'origine.
    expect(rows[3]?.[1]).toBe(serializedObject);

    // Ligne 5 : sérialisation invalide (longueur fausse), cellule ignorée, toujours la valeur d'origine.
    expect(rows[4]?.[2]).toBe(invalidSerialized);

    const { json: second } = await h.call('bridge', 'data.search_replace', {
      table, search: SEARCH, replace: REPLACE, dry_run: false, confirm: 'test',
    });
    expect(second?.ok).toBe(true);
    expect(second?.rows_changed).toBe(0);
    expect(second?.cells_changed).toBe(0);
    expect(second?.affected).toBe(0);
  });

  test('moteur MyISAM : exécution réelle refusée (pas de garantie transactionnelle), aucun UPDATE au journal', async () => {
    const before = sql(`SELECT label FROM \`${myisamTable}\` ORDER BY id`);
    const n = await countQueriesWith(`UPDATE \`${myisamTable}\``, async () => {
      const { status, json } = await h.call('bridge', 'data.search_replace', {
        table: myisamTable, search: SEARCH, replace: REPLACE, dry_run: false, confirm: 'test',
      });
      expect(status).toBe(400);
      expect(json?.ok).toBe(false);
      expect(String(json?.error)).toMatch(/MyISAM|moteur|transactionnelle/i);
    });
    expect(n).toBe(0);
    expect(sql(`SELECT label FROM \`${myisamTable}\` ORDER BY id`)).toBe(before);
  });

  test('moteur MyISAM : dry_run reste autorisé (lecture seule, aucune garantie requise)', async () => {
    const { status, json } = await h.call('bridge', 'data.search_replace', {
      table: myisamTable, search: SEARCH, replace: REPLACE, dry_run: true,
    });
    expect(status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.rows_changed).toBe(1);
  });

  test('exécution réelle (P1) : le SELECT se fait avec FOR UPDATE dans la transaction d\'écriture ; absent en dry_run', async () => {
    // general_log (mysql.general_log) est cumulatif entre appels : on le purge pour isoler chaque fenêtre.
    sql('TRUNCATE TABLE mysql.general_log', 'mysql');
    const nReal = await countQueriesWith('FOR UPDATE', async () => {
      const { status, json } = await h.call('bridge', 'data.search_replace', {
        table: forUpdateTable, search: SEARCH, replace: REPLACE, dry_run: false, confirm: 'test',
      });
      expect(status).toBe(200);
      expect(json?.ok).toBe(true);
      expect(json?.rows_changed).toBe(1);
    });
    expect(nReal).toBeGreaterThan(0);

    sql('TRUNCATE TABLE mysql.general_log', 'mysql');
    const nDry = await countQueriesWith('FOR UPDATE', async () => {
      const { json } = await h.call('bridge', 'data.search_replace', {
        table: forUpdateTable, search: REPLACE, replace: SEARCH, dry_run: true,
      });
      expect(json?.ok).toBe(true);
    });
    expect(nDry).toBe(0);
  });

  test('cellule ré-sérialisée sans remplacement réel (précision d\'un double) : non comptée, non réécrite', async () => {
    const before = sql(`SELECT label FROM \`${renormTable}\` ORDER BY id`);
    const { status, json } = await h.call('bridge', 'data.search_replace', {
      table: renormTable, search: '0.10000000000000001', replace: 'ignored', dry_run: false, confirm: 'test',
    });
    expect(status).toBe(200);
    expect(json?.ok).toBe(true);
    expect(json?.rows_scanned).toBe(1);
    expect(json?.rows_changed).toBe(0);
    expect(json?.cells_changed).toBe(0);
    expect(json?.replacements).toBe(0);
    expect(sql(`SELECT label FROM \`${renormTable}\` ORDER BY id`)).toBe(before);
  });

  test('journal (I8) : aucune trace du texte search/replace, seulement empreinte sha256 + longueur', async () => {
    const secretSearch = 'SUPER_SECRET_TOKEN_XYZ';
    const secretReplace = 'whatever-replacement-text';
    await h.call('bridge', 'data.search_replace', {
      table: forUpdateTable, search: secretSearch, replace: secretReplace, dry_run: true,
    });
    const entries = h.logLines().filter((e) => e.action === 'data.search_replace' && e.event === 'ok');
    expect(entries.length).toBeGreaterThan(0);
    const raw = JSON.stringify(entries);
    expect(raw).not.toContain(secretSearch);
    expect(raw).not.toContain(secretReplace);
    const last = entries[entries.length - 1];
    expect(last).toHaveProperty('search_sha256');
    expect(last).toHaveProperty('search_length', secretSearch.length);
    expect(last).toHaveProperty('replace_sha256');
    expect(last).toHaveProperty('replace_length', secretReplace.length);
  });
});
