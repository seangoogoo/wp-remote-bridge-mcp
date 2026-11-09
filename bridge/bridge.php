<?php
// Point d'entrée SQL du pont (plan §3, §4). Actions : ping, schema.tables, schema.describe,
// schema.columns, query.read, query.explain, query.write, export.table. wp.run est refusé ici (I10, run.php).
//
// La classification SQL (lecture / écriture / interdit) est faite entièrement dans ce fichier
// et est la seule autorité (I3) : aucune confiance n'est accordée au client, qui ne fait qu'une
// classification indicative côté TypeScript pour l'ergonomie de l'agent.

/* ---------------------------------------------------------------------------------------------
 * Classification SQL (I2, I3, I4)
 * ------------------------------------------------------------------------------------------- */

/** Liste noire absolue (I4), appliquée sur le code SQL une fois chaînes et commentaires retirés. */
const WRB_SQL_BLACKLIST = [
    '/\bDROP\s+DATABASE\b/i',
    '/\bCREATE\s+USER\b/i',
    '/\bGRANT\b/i',
    '/\bREVOKE\b/i',
    '/\bSET\s+GLOBAL\b/i',
    '/\bINTO\s+OUTFILE\b/i',
    '/\bINTO\s+DUMPFILE\b/i',
    '/\bLOAD\s+DATA\b/i',
    '/\bLOAD_FILE\s*\(/i',
    '/\bSHUTDOWN\b/i',
    '/\bKILL\b/i',
    '/\bINSTALL\s+PLUGIN\b/i',
    '/\bCALL\b/i',
    '/\bPREPARE\b/i',
    '/\bHANDLER\b/i',
    '/\bLOCK\s+TABLES\b/i',
];

/** Caractère à la position $i, ou chaîne vide hors bornes (évite les avertissements PHP). */
function wrb_char(string $s, int $i): string
{
    return $i >= 0 && $i < strlen($s) ? $s[$i] : '';
}

function wrb_skip_ws(string $s, int $i): int
{
    $len = strlen($s);
    while ($i < $len && ctype_space($s[$i])) $i++;
    return $i;
}

function wrb_skip_ident(string $s, int $i): int
{
    $len = strlen($s);
    while ($i < $len && (ctype_alnum($s[$i]) || $s[$i] === '_')) $i++;
    return $i;
}

/** $s[$i] doit être '(' ; renvoie la position juste après la parenthèse fermante correspondante. */
function wrb_skip_parens(string $s, int $i): int
{
    $len = strlen($s);
    $depth = 0;
    while ($i < $len) {
        if ($s[$i] === '(') {
            $depth++;
        } elseif ($s[$i] === ')') {
            $depth--;
            if ($depth === 0) return $i + 1;
        }
        $i++;
    }
    return $i;
}

/** Reconnaît un mot-clé (insensible à la casse, bordé) à la position $i ; renvoie la position après, ou null. */
function wrb_match_word(string $s, int $i, string $word): ?int
{
    $len = strlen($word);
    if (strcasecmp(substr($s, $i, $len), $word) !== 0) return null;
    $next = wrb_char($s, $i + $len);
    if ($next !== '' && (ctype_alnum($next) || $next === '_')) return null;
    return $i + $len;
}

/**
 * Retire d'une requête SQL les chaînes ('...', "...", `...`) et les commentaires (--, #, /* *​/),
 * en préservant tout le reste tel quel pour l'analyse des mots-clés. Signale séparément :
 * - un point-virgule trouvé hors chaîne/commentaire (I2, plusieurs instructions) ;
 * - un commentaire exécutable /*! ... *​/ ou /*M! ... *​/ (traité comme du code, voir wrb_classify_sql).
 */
function wrb_sql_strip(string $sql): array
{
    $len = strlen($sql);
    $i = 0;
    $out = '';
    $semicolon = false;
    $execComment = false;
    while ($i < $len) {
        $c = $sql[$i];
        if ($c === '-' && wrb_char($sql, $i + 1) === '-') {
            $i += 2;
            while ($i < $len && $sql[$i] !== "\n") $i++;
            continue;
        }
        if ($c === '#') {
            $i++;
            while ($i < $len && $sql[$i] !== "\n") $i++;
            continue;
        }
        if ($c === '/' && wrb_char($sql, $i + 1) === '*') {
            $b1 = wrb_char($sql, $i + 2);
            $b2 = wrb_char($sql, $i + 3);
            if ($b1 === '!' || (($b1 === 'M' || $b1 === 'm') && $b2 === '!')) {
                $execComment = true;
            }
            $i += 2;
            while ($i < $len && !($sql[$i] === '*' && wrb_char($sql, $i + 1) === '/')) $i++;
            $i = min($i + 2, $len);
            continue;
        }
        if ($c === "'" || $c === '"' || $c === '`') {
            $quote = $c;
            $i++;
            while ($i < $len) {
                if ($quote !== '`' && $sql[$i] === '\\') {
                    $i += 2;
                    continue;
                }
                if ($sql[$i] === $quote) {
                    if (wrb_char($sql, $i + 1) === $quote) {
                        $i += 2;
                        continue;
                    }
                    $i++;
                    break;
                }
                $i++;
            }
            $out .= ' ';
            continue;
        }
        if ($c === ';') {
            $semicolon = true;
            $i++;
            continue;
        }
        $out .= $c;
        $i++;
    }
    return ['code' => $out, 'semicolon' => $semicolon, 'exec_comment' => $execComment];
}

/** Résout le verbe de l'instruction principale, en traversant un éventuel WITH [RECURSIVE] (CTE). */
function wrb_sql_main_verb(string $code): string
{
    $i = wrb_skip_ws($code, 0);
    $start = $i;
    $i = wrb_skip_ident($code, $i);
    $word = strtoupper(substr($code, $start, $i - $start));
    if ($word !== 'WITH') return $word;

    $i = wrb_skip_ws($code, $i);
    $j = wrb_match_word($code, $i, 'RECURSIVE');
    if ($j !== null) $i = wrb_skip_ws($code, $j);

    while (true) {
        $i = wrb_skip_ident($code, $i);
        $i = wrb_skip_ws($code, $i);
        if (wrb_char($code, $i) === '(') {
            $i = wrb_skip_parens($code, $i);
            $i = wrb_skip_ws($code, $i);
        }
        $j = wrb_match_word($code, $i, 'AS');
        if ($j === null) break;
        $i = wrb_skip_ws($code, $j);
        if (wrb_char($code, $i) !== '(') break;
        $i = wrb_skip_parens($code, $i);
        $i = wrb_skip_ws($code, $i);
        if (wrb_char($code, $i) === ',') {
            $i++;
            $i = wrb_skip_ws($code, $i);
            continue;
        }
        break;
    }

    $start = $i;
    $i = wrb_skip_ident($code, $i);
    return strtoupper(substr($code, $start, $i - $start));
}

/**
 * Classification SQL (I3), seule autorité. Renvoie ['class' => 'read'|'write'|'forbidden', 'reason' => string].
 * Les commentaires exécutables /*! *​/ et /*M! *​/ sont traités comme du code dangereux non analysable :
 * choix le plus sûr, ils sont donc systématiquement interdits plutôt qu'exécutés tels quels.
 */
function wrb_classify_sql(string $sql): array
{
    if (trim($sql) === '') return ['class' => 'forbidden', 'reason' => 'requête vide'];

    $stripped = wrb_sql_strip($sql);
    if ($stripped['exec_comment']) {
        return ['class' => 'forbidden', 'reason' => "commentaire exécutable (/*! ou /*M!) interdit"];
    }
    if ($stripped['semicolon']) {
        return ['class' => 'forbidden', 'reason' => 'point-virgule détecté hors chaîne/commentaire (une seule instruction autorisée)'];
    }

    $code = $stripped['code'];
    if (trim($code) === '') {
        return ['class' => 'forbidden', 'reason' => 'requête vide après retrait des commentaires'];
    }

    foreach (WRB_SQL_BLACKLIST as $pattern) {
        if (preg_match($pattern, $code) === 1) {
            return ['class' => 'forbidden', 'reason' => 'mot-clé interdit'];
        }
    }

    $verb = wrb_sql_main_verb($code);
    $writeVerbs = ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'];
    $readVerbs = ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'];

    if (in_array($verb, $writeVerbs, true)) {
        return ['class' => 'write', 'reason' => "instruction d'écriture"];
    }
    if (in_array($verb, $readVerbs, true)) {
        if ($verb === 'SELECT') {
            if (preg_match('/\bINTO\b/i', $code) === 1) {
                return ['class' => 'forbidden', 'reason' => 'SELECT ... INTO interdit'];
            }
            if (preg_match('/\bFOR\s+UPDATE\b/i', $code) === 1 || preg_match('/\bLOCK\s+IN\s+SHARE\s+MODE\b/i', $code) === 1) {
                return ['class' => 'write', 'reason' => 'verrou de lecture classé écriture'];
            }
        }
        return ['class' => 'read', 'reason' => 'instruction de lecture'];
    }

    return ['class' => 'forbidden', 'reason' => 'instruction non reconnue'];
}

/** Refuse l'appel si la classification ne correspond pas à $want ; message distinct selon le motif. */
function wrb_require_class(array $cls, string $want, string $action): void
{
    if ($cls['class'] === $want) return;
    if ($cls['class'] === 'forbidden') {
        wrb_fail($action, 'instruction interdite (' . $cls['reason'] . ')', 400);
    }
    if ($want === 'read') {
        wrb_fail($action, "écriture refusée pour une action de lecture (utiliser query.write)", 400);
    }
    wrb_fail($action, "lecture refusée : action exige une instruction d'écriture (INSERT/UPDATE/DELETE/REPLACE)", 400);
}

/* ---------------------------------------------------------------------------------------------
 * Aides communes aux actions SQL
 * ------------------------------------------------------------------------------------------- */

/**
 * Tables non transactionnelles (moteur autre qu'InnoDB) et vues de la base courante dont le nom apparaît
 * comme mot entier dans $sql. Volontairement prudent : un faux positif (nom présent dans une chaîne)
 * refuse un dry_run, jamais l'inverse. Une vue est comptée : ses tables d'origine sont inconnues.
 */
function wrb_non_transactional_mentions(PDO $pdo, string $sql): array
{
    $names = $pdo->query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"
        . " AND (TABLE_TYPE = 'VIEW' OR UPPER(ENGINE) <> 'INNODB')")->fetchAll(PDO::FETCH_COLUMN);
    $found = [];
    foreach ($names as $name) {
        if (preg_match('/(?<![A-Za-z0-9_$])' . preg_quote((string) $name, '/') . '(?![A-Za-z0-9_$])/i', $sql)) {
            $found[] = (string) $name;
        }
    }
    return $found;
}

/** Délai maximal d'exécution côté serveur (I5), selon le moteur. */
function wrb_set_statement_timeout(PDO $pdo, int $seconds): void
{
    if (wrb_is_mariadb($pdo)) {
        $pdo->exec('SET SESSION max_statement_time = ' . ($seconds * 1000));
    } else {
        $pdo->exec('SET SESSION MAX_EXECUTION_TIME = ' . ($seconds * 1000));
    }
}

/** Message d'erreur SQL nettoyé (I8 appliqué par wrb_fail en aval). */
function wrb_pdo_error_message(Throwable $e): string
{
    return 'erreur SQL : ' . $e->getMessage();
}

/** Noms de colonnes d'un résultat, dans l'ordre. */
function wrb_stmt_columns(PDOStatement $stmt): array
{
    $columns = [];
    for ($i = 0; $i < $stmt->columnCount(); $i++) {
        $meta = $stmt->getColumnMeta($i);
        $columns[] = $meta['name'] ?? (string) $i;
    }
    return $columns;
}

/** Lit au plus $limit lignes (≤ 1000, I5) et jusqu'à 2 Mo de JSON ; signale la troncature. */
function wrb_fetch_bounded(PDOStatement $stmt, int $limit): array
{
    $cap = max(1, min($limit, 1000));
    $columns = wrb_stmt_columns($stmt);
    $rows = [];
    $bytes = 0;
    $truncated = false;
    while (($row = $stmt->fetch(PDO::FETCH_NUM)) !== false) {
        if (count($rows) >= $cap) {
            $truncated = true;
            break;
        }
        $size = strlen((string) json_encode($row, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        if ($bytes + $size > 2 * 1024 * 1024 && count($rows) > 0) {
            $truncated = true;
            break;
        }
        $rows[] = $row;
        $bytes += $size;
    }
    return [$columns, $rows, $truncated];
}

/** Lit toutes les lignes, sans plafond de nombre, jusqu'à 2 Mo de JSON ; signale la troncature. */
function wrb_fetch_bytes_bounded(PDOStatement $stmt): array
{
    $rows = [];
    $bytes = 0;
    $truncated = false;
    while (($row = $stmt->fetch(PDO::FETCH_NUM)) !== false) {
        $size = strlen((string) json_encode($row, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        if ($bytes + $size > 2 * 1024 * 1024 && count($rows) > 0) {
            $truncated = true;
            break;
        }
        $rows[] = $row;
        $bytes += $size;
    }
    return [$rows, $truncated];
}

function wrb_elapsed(float $start): int
{
    return (int) round((microtime(true) - $start) * 1000);
}

/** Empreinte et extrait tronqué d'un SQL pour le journal (I9), sans jamais logger les paramètres. */
function wrb_sql_log_fields(string $sql): array
{
    return ['sql_sha256' => hash('sha256', $sql), 'sql' => mb_substr($sql, 0, 500)];
}

/** Réponse de succès : journalise (I9) puis répond en JSON avec elapsed_ms. */
function wrb_respond(string $action, array $data, array $logExtra, float $start): never
{
    $elapsed = wrb_elapsed($start);
    wrb_log(['event' => 'ok', 'action' => $action, 'elapsed_ms' => $elapsed] + $logExtra);
    wrb_json(['ok' => true, 'action' => $action, 'elapsed_ms' => $elapsed] + $data);
}

/* ---------------------------------------------------------------------------------------------
 * Recherche/remplacement (data.search_replace), gestion des valeurs sérialisées PHP
 * ------------------------------------------------------------------------------------------- */

/** Profondeur maximale de récursion (tableaux imbriqués, double/triple sérialisation) avant abandon
 * de la cellule comme sérialisation invalide — protège contre une structure imbriquée pathologique. */
const WRB_SR_MAX_DEPTH = 64;

/**
 * Parcourt récursivement une structure désérialisée (tableaux, clés et valeurs de chaîne) et remplace
 * $search par $replace. $hasObject signale un objet rencontré (devenu __PHP_Incomplete_Class après
 * unserialize(allowed_classes: false), non réinscriptible) ; $hasInvalid signale une sous-chaîne
 * sérialisée imbriquée dont la désérialisation échoue, ou une profondeur excédant WRB_SR_MAX_DEPTH.
 * Dans les deux cas, l'appelant abandonne la cellule entière (I8 : jamais d'écriture partielle d'une
 * structure sérialisée).
 */
function wrb_sr_walk(mixed $data, string $search, string $replace, array &$stats, bool &$hasObject, bool &$hasInvalid, int $depth = 0): mixed
{
    if ($depth > WRB_SR_MAX_DEPTH) {
        $hasInvalid = true;
        return $data;
    }
    if (is_object($data)) {
        $hasObject = true;
        return $data;
    }
    if (is_array($data)) {
        $out = [];
        foreach ($data as $k => $v) {
            if ($hasObject || $hasInvalid) return $data;
            $newKey = is_string($k) ? wrb_sr_walk_string($k, $search, $replace, $stats, $hasObject, $hasInvalid, $depth + 1) : $k;
            $out[$newKey] = wrb_sr_walk($v, $search, $replace, $stats, $hasObject, $hasInvalid, $depth + 1);
        }
        return $hasObject || $hasInvalid ? $data : $out;
    }
    if (is_string($data)) {
        return wrb_sr_walk_string($data, $search, $replace, $stats, $hasObject, $hasInvalid, $depth);
    }
    return $data;
}

/** Remplace $search par $replace dans une chaîne simple, ou recurse si la chaîne est elle-même sérialisée (double sérialisation WordPress). */
function wrb_sr_walk_string(string $s, string $search, string $replace, array &$stats, bool &$hasObject, bool &$hasInvalid, int $depth = 0): string
{
    if ($depth > WRB_SR_MAX_DEPTH) {
        $hasInvalid = true;
        return $s;
    }
    if (!str_contains($s, $search)) return $s;
    if ($s === 'N;') return $s;
    if (wrb_is_serialized($s)) {
        $inner = @unserialize($s, ['allowed_classes' => false]);
        if ($inner === false && $s !== 'b:0;') {
            $hasInvalid = true;
            return $s;
        }
        $replacedInner = wrb_sr_walk($inner, $search, $replace, $stats, $hasObject, $hasInvalid, $depth + 1);
        if ($hasObject || $hasInvalid) return $s;
        return serialize($replacedInner);
    }
    $count = 0;
    $new = str_replace($search, $replace, $s, $count);
    $stats['replacements'] += $count;
    return $new;
}

/**
 * Traite une cellule (valeur de colonne) : remplacement sérialisé-aware. $stats accumule 'replacements'
 * (occurrences remplacées), 'skipped_serialized_objects' et 'skipped_invalid_serialized' — jamais le
 * contenu de la ligne elle-même (I8), seulement ces compteurs sont journalisés.
 */
function wrb_sr_process_value(string $value, string $search, string $replace, array &$stats): string
{
    if (!str_contains($value, $search)) return $value;
    if ($value === 'N;') return $value;
    if (wrb_is_serialized($value)) {
        $unserialized = @unserialize($value, ['allowed_classes' => false]);
        if ($unserialized === false && $value !== 'b:0;') {
            $stats['skipped_invalid_serialized']++;
            return $value;
        }
        $hasObject = false;
        $hasInvalid = false;
        $replaced = wrb_sr_walk($unserialized, $search, $replace, $stats, $hasObject, $hasInvalid);
        if ($hasObject) {
            $stats['skipped_serialized_objects']++;
            return $value;
        }
        if ($hasInvalid) {
            $stats['skipped_invalid_serialized']++;
            return $value;
        }
        return serialize($replaced);
    }
    $count = 0;
    $new = str_replace($search, $replace, $value, $count);
    $stats['replacements'] += $count;
    return $new;
}

/** Reproduit l'algorithme `is_serialized()` de WordPress core : détection sans tenter de désérialiser. */
function wrb_is_serialized(string $data): bool
{
    $data = trim($data);
    if ($data === 'N;') return true;
    if (strlen($data) < 4 || $data[1] !== ':') return false;
    $last = substr($data, -1);
    if ($last !== ';' && $last !== '}') return false;
    $token = $data[0];
    if ($token === 's') {
        if (substr($data, -2, 1) !== '"') return false;
        return (bool) preg_match('/^s:[0-9]+:/', $data);
    }
    if ($token === 'a' || $token === 'O' || $token === 'E') return (bool) preg_match('/^' . $token . ':[0-9]+:/', $data);
    if ($token === 'b' || $token === 'i' || $token === 'd') return (bool) preg_match('/^' . $token . ':[0-9.E+-]+;$/', $data);
    return false;
}

/** Objet (y compris `__PHP_Incomplete_Class`) n'importe où dans une valeur désérialisée : refus de round-trip. */
function wrb_value_has_object($value): bool
{
    if (is_object($value)) return true;
    if (is_array($value)) {
        foreach ($value as $v) {
            if (wrb_value_has_object($v)) return true;
        }
    }
    return false;
}

/**
 * Décode une valeur de `wp_options` potentiellement sérialisée en PHP, sans jamais exécuter de code
 * (`allowed_classes => false`) ni renvoyer un objet non reconstruit. Renvoie [valeur, decoded, serialized].
 */
function wrb_option_decode(string $raw): array
{
    if (!wrb_is_serialized($raw)) return [$raw, true, false];
    $value = @unserialize($raw, ['allowed_classes' => false]);
    if ($value === false && $raw !== 'b:0;') return [$raw, false, true];
    if (wrb_value_has_object($value)) return [$raw, false, true];
    return [$value, true, true];
}

/**
 * Encode une valeur pour `wp_options` : sérialisée si $serialize (tableau JSON, ou valeur existante déjà
 * sérialisée), sinon convention WordPress pour les scalaires (false/null → '', true → '1').
 */
function wrb_option_encode($value, bool $serialize): string
{
    if ($serialize) return serialize($value);
    if ($value === null || $value === false) return '';
    if ($value === true) return '1';
    return (string) $value;
}

/* ---------------------------------------------------------------------------------------------
 * Dispatch
 * ------------------------------------------------------------------------------------------- */

$start = microtime(true);
$p = wrb_authenticate();
$action = $p['action'];

try {
    switch ($action) {
        case 'ping':
            $pdo = wrb_pdo();
            wrb_respond($action, [
                'version' => WRB_CONFIG['version'],
                'env' => WRB_CONFIG['env'],
                'php' => PHP_VERSION,
                'db_engine' => wrb_is_mariadb($pdo) ? 'MariaDB' : 'MySQL',
                'db_version' => (string) $pdo->getAttribute(PDO::ATTR_SERVER_VERSION),
                'enabled_until' => wrb_enabled_until(),
                'policy' => ['allow_write' => WRB_CONFIG['allow_write'], 'allow_run' => WRB_CONFIG['allow_run']],
            ], [], $start);
            break;

        case 'schema.tables':
            $like = isset($p['like']) ? (string) $p['like'] : null;
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            $sql = 'SELECT TABLE_NAME, ENGINE, TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH FROM information_schema.TABLES'
                . " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'";
            $params = [];
            if ($like !== null) {
                $sql .= ' AND TABLE_NAME LIKE ?';
                $params[] = $like;
            }
            $sql .= ' ORDER BY TABLE_NAME';
            try {
                $stmt = $pdo->prepare($sql);
                $stmt->execute($params);
                $rows = $stmt->fetchAll(PDO::FETCH_NUM);
            } catch (Throwable $e) {
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond(
                $action,
                ['columns' => ['name', 'engine', 'rows', 'data_bytes', 'index_bytes'], 'rows' => $rows],
                ['rows_count' => count($rows)],
                $start,
            );
            break;

        case 'schema.describe':
            $table = (string) ($p['table'] ?? '');
            if (!preg_match('/^[A-Za-z0-9_]+$/', $table)) wrb_fail($action, 'nom de table invalide', 400);
            $pdo = wrb_pdo();
            $quoted = '`' . str_replace('`', '``', $table) . '`';
            try {
                $colsStmt = $pdo->query("SHOW FULL COLUMNS FROM $quoted");
                $colNames = wrb_stmt_columns($colsStmt);
                $cols = $colsStmt->fetchAll(PDO::FETCH_NUM);
                $idx = $pdo->query("SHOW INDEX FROM $quoted")->fetchAll(PDO::FETCH_ASSOC);
                $create = $pdo->query("SHOW CREATE TABLE $quoted")->fetch(PDO::FETCH_NUM)[1] ?? '';
            } catch (Throwable $e) {
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond(
                $action,
                ['columns' => $colNames, 'rows' => $cols, 'indexes' => $idx, 'create' => $create],
                ['table' => $table],
                $start,
            );
            break;

        case 'schema.columns':
            $like = isset($p['like']) ? (string) $p['like'] : null;
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            $sql = 'SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS'
                . ' WHERE TABLE_SCHEMA = DATABASE()';
            $params = [];
            if ($like !== null) {
                $sql .= ' AND TABLE_NAME LIKE ?';
                $params[] = $like;
            }
            $sql .= ' ORDER BY TABLE_NAME, ORDINAL_POSITION';
            try {
                $stmt = $pdo->prepare($sql);
                $stmt->execute($params);
                [$rows, $truncated] = wrb_fetch_bytes_bounded($stmt);
            } catch (Throwable $e) {
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond(
                $action,
                ['columns' => ['table', 'column', 'type', 'nullable', 'key'], 'rows' => $rows, 'truncated' => $truncated],
                ['rows_count' => count($rows)],
                $start,
            );
            break;

        case 'query.read':
            $sql = (string) ($p['sql'] ?? '');
            $params = array_values(is_array($p['params'] ?? null) ? $p['params'] : []);
            $limit = (int) ($p['limit'] ?? 1000);
            if ($limit < 1 || $limit > 1000) $limit = 1000;
            wrb_require_class(wrb_classify_sql($sql), 'read', $action);
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            try {
                $pdo->exec('START TRANSACTION READ ONLY');
                $stmt = $pdo->prepare($sql);
                $stmt->execute($params);
                [$columns, $rows, $truncated] = wrb_fetch_bounded($stmt, $limit);
                $pdo->exec('ROLLBACK');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond(
                $action,
                ['columns' => $columns, 'rows' => $rows, 'truncated' => $truncated],
                wrb_sql_log_fields($sql) + ['rows_count' => count($rows)],
                $start,
            );
            break;

        case 'query.explain':
            $sql = (string) ($p['sql'] ?? '');
            $params = array_values(is_array($p['params'] ?? null) ? $p['params'] : []);
            wrb_require_class(wrb_classify_sql($sql), 'read', $action);
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            try {
                $pdo->exec('START TRANSACTION READ ONLY');
                $stmt = $pdo->prepare('EXPLAIN FORMAT=JSON ' . $sql);
                $stmt->execute($params);
                $raw = $stmt->fetchColumn();
                $pdo->exec('ROLLBACK');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond($action, ['plan' => json_decode((string) $raw, true)], wrb_sql_log_fields($sql), $start);
            break;

        case 'query.write':
            if (!WRB_CONFIG['allow_write']) wrb_fail($action, 'écriture désactivée pour cet environnement', 400);
            $confirm = (string) ($p['confirm'] ?? '');
            if ($confirm !== WRB_CONFIG['env']) {
                wrb_fail($action, "confirmation invalide : confirm doit être le nom de l'environnement", 400);
            }
            $sql = (string) ($p['sql'] ?? '');
            $params = array_values(is_array($p['params'] ?? null) ? $p['params'] : []);
            $dryRun = !array_key_exists('dry_run', $p) || (bool) $p['dry_run'];
            wrb_require_class(wrb_classify_sql($sql), 'write', $action);
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            if ($dryRun) {
                $unsafe = wrb_non_transactional_mentions($pdo, $sql);
                if ($unsafe !== []) {
                    wrb_fail($action, 'dry_run impossible : ' . implode(', ', $unsafe)
                        . " n'est pas une table transactionnelle (InnoDB) ; le ROLLBACK n'annulerait pas l'écriture", 400);
                }
            }
            try {
                $pdo->exec('START TRANSACTION');
                $stmt = $pdo->prepare($sql);
                $stmt->execute($params);
                $affected = $stmt->rowCount();
                $pdo->exec($dryRun ? 'ROLLBACK' : 'COMMIT');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond(
                $action,
                ['affected' => $affected, 'dry_run' => $dryRun],
                wrb_sql_log_fields($sql) + ['affected' => $affected],
                $start,
            );
            break;

        case 'export.table':
            $table = (string) ($p['table'] ?? '');
            if (!preg_match('/^[A-Za-z0-9_]+$/', $table)) wrb_fail($action, 'nom de table invalide', 400);
            $offset = max(0, (int) ($p['offset'] ?? 0));
            $limit = (int) ($p['limit'] ?? 1000);
            if ($limit < 1 || $limit > 1000) $limit = 1000;
            $where = isset($p['where']) ? (string) $p['where'] : '';
            $pdo = wrb_pdo();
            $quoted = '`' . str_replace('`', '``', $table) . '`';
            try {
                $pk = array_column(
                    $pdo->query("SHOW KEYS FROM $quoted WHERE Key_name = 'PRIMARY'")->fetchAll(PDO::FETCH_ASSOC),
                    'Column_name',
                );
            } catch (Throwable $e) {
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            $orderBy = $pk !== [] ? implode(', ', array_map(static fn($c) => '`' . str_replace('`', '``', $c) . '`', $pk)) : '1';
            $sql = "SELECT * FROM $quoted" . ($where !== '' ? " WHERE $where" : '') . " ORDER BY $orderBy LIMIT ? OFFSET ?";
            wrb_require_class(wrb_classify_sql($sql), 'read', $action);
            wrb_set_statement_timeout($pdo, 15);
            try {
                $pdo->exec('START TRANSACTION READ ONLY');
                $stmt = $pdo->prepare($sql);
                $stmt->bindValue(1, $limit, PDO::PARAM_INT);
                $stmt->bindValue(2, $offset, PDO::PARAM_INT);
                $stmt->execute();
                $columns = wrb_stmt_columns($stmt);
                $rows = [];
                $count = 0;
                while (($row = $stmt->fetch(PDO::FETCH_NUM)) !== false) {
                    $rows[] = array_map(static fn($v) => $v === null ? null : (string) $v, $row);
                    $count++;
                }
                $pdo->exec('ROLLBACK');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            $data = ['columns' => $columns, 'rows' => $rows, 'next_offset' => $count < $limit ? null : $offset + $count];
            if ($offset === 0) {
                $data['create'] = $pdo->query("SHOW CREATE TABLE $quoted")->fetch(PDO::FETCH_NUM)[1] ?? '';
            }
            wrb_respond($action, $data, ['table' => $table, 'rows_count' => $count], $start);
            break;

        case 'data.search_replace':
            $table = (string) ($p['table'] ?? '');
            if (!preg_match('/^[A-Za-z0-9_]+$/', $table)) wrb_fail($action, 'nom de table invalide', 400);
            $search = (string) ($p['search'] ?? '');
            if ($search === '') wrb_fail($action, 'search ne peut pas être vide', 400);
            $replace = (string) ($p['replace'] ?? '');
            $limit = (int) ($p['limit'] ?? 200);
            if ($limit < 1) $limit = 200;
            if ($limit > 500) $limit = 500;
            $after = array_key_exists('after', $p) ? $p['after'] : null;
            if ($after !== null && !is_string($after) && !is_int($after) && !is_float($after)) {
                wrb_fail($action, 'after doit être une chaîne, un nombre ou null', 400);
            }
            $dryRun = !array_key_exists('dry_run', $p) || (bool) $p['dry_run'];
            $pdo = wrb_pdo();
            $quoted = '`' . str_replace('`', '``', $table) . '`';
            wrb_set_statement_timeout($pdo, 15);
            try {
                $existsStmt = $pdo->prepare(
                    "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'"
                );
                $existsStmt->execute([$table]);
                $engine = $existsStmt->fetchColumn();
                if ($engine === false) wrb_fail($action, "table « $table » inconnue", 400);

                $pkRows = $pdo->query("SHOW KEYS FROM $quoted WHERE Key_name = 'PRIMARY'")->fetchAll(PDO::FETCH_ASSOC);
                $pkCols = array_column($pkRows, 'Column_name');
                if (count($pkCols) !== 1) {
                    wrb_fail($action, "table « $table » sans clé primaire à colonne unique : search_replace refusé", 400);
                }
                $pk = $pkCols[0];

                $colStmt = $pdo->prepare(
                    'SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?'
                );
                $colStmt->execute([$table]);
                $allColumns = $colStmt->fetchAll(PDO::FETCH_KEY_PAIR);
            } catch (Throwable $e) {
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }

            $textTypes = ['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'];
            if (isset($p['columns']) && is_array($p['columns'])) {
                $columns = [];
                foreach ($p['columns'] as $c) {
                    $c = (string) $c;
                    if (!preg_match('/^[A-Za-z0-9_]+$/', $c)) wrb_fail($action, "nom de colonne invalide : $c", 400);
                    if (!array_key_exists($c, $allColumns)) wrb_fail($action, "colonne inconnue : $c", 400);
                    if ($c !== $pk) $columns[] = $c;
                }
            } else {
                $columns = [];
                foreach ($allColumns as $name => $type) {
                    if ($name !== $pk && in_array($type, $textTypes, true)) $columns[] = $name;
                }
            }
            if ($columns === []) wrb_fail($action, 'aucune colonne candidate pour search_replace', 400);

            if (!$dryRun) {
                if (!WRB_CONFIG['allow_write']) wrb_fail($action, 'écriture désactivée pour cet environnement', 400);
                $confirm = (string) ($p['confirm'] ?? '');
                if ($confirm !== WRB_CONFIG['env']) {
                    wrb_fail($action, "confirmation invalide : confirm doit être le nom de l'environnement", 400);
                }
                if (strcasecmp((string) $engine, 'InnoDB') !== 0) {
                    wrb_fail(
                        $action,
                        "table « $table » : moteur $engine sans garantie transactionnelle (pas de SELECT ... FOR UPDATE ni de "
                        . "COMMIT/ROLLBACK atomique) ; search_replace réel refusé sur cette table, seul dry_run est permis",
                        400,
                    );
                }
            }

            $quotedPk = '`' . str_replace('`', '``', $pk) . '`';
            $quotedCols = array_map(static fn($c) => '`' . str_replace('`', '``', $c) . '`', $columns);
            $selectList = implode(', ', array_merge([$quotedPk], $quotedCols));
            $sql = "SELECT $selectList FROM $quoted" . ($after !== null ? " WHERE $quotedPk > ?" : '') . " ORDER BY $quotedPk LIMIT ?"
                . (!$dryRun ? ' FOR UPDATE' : '');

            $stats = ['replacements' => 0, 'skipped_serialized_objects' => 0, 'skipped_invalid_serialized' => 0];
            $rowsScanned = 0;
            $rowsChanged = 0;
            $cellsChanged = 0;
            $updates = [];
            $lastPk = null;
            try {
                // P1 : hors dry_run, le SELECT ... FOR UPDATE et les UPDATE s'exécutent dans UNE seule
                // transaction d'écriture — aucune ligne modifiée entre temps par un autre processus ne
                // peut être écrasée par une valeur périmée recalculée depuis un ancien instantané. En
                // dry_run : lecture seule, aucun DML.
                $pdo->exec($dryRun ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
                $stmt = $pdo->prepare($sql);
                $i = 1;
                if ($after !== null) {
                    if (is_int($after)) $stmt->bindValue($i++, $after, PDO::PARAM_INT);
                    else $stmt->bindValue($i++, (string) $after);
                }
                $stmt->bindValue($i, $limit, PDO::PARAM_INT);
                $stmt->execute();
                while (($row = $stmt->fetch(PDO::FETCH_ASSOC)) !== false) {
                    $rowsScanned++;
                    $pkValue = $row[$pk];
                    $lastPk = $pkValue;
                    $rowChanged = false;
                    $newValues = [];
                    foreach ($columns as $col) {
                        $val = $row[$col];
                        if ($val === null) continue;
                        $val = (string) $val;
                        $before = $stats['replacements'];
                        $new = wrb_sr_process_value($val, $search, $replace, $stats);
                        if ($new === $val || $stats['replacements'] - $before <= 0) {
                            // Pas de remplacement effectif : soit la cellule est inchangée, soit
                            // serialize() l'a simplement renormalisée (ex. précision d'un double) sans
                            // qu'une occurrence de $search ait été trouvée dans son contenu réel — ne
                            // pas réécrire, et restaurer un compteur éventuellement pollué par un
                            // parcours imbriqué abandonné en cours de route (objet/invalide) (P3).
                            $stats['replacements'] = $before;
                            continue;
                        }
                        $rowChanged = true;
                        $cellsChanged++;
                        $newValues[$col] = $new;
                    }
                    if ($rowChanged) {
                        $rowsChanged++;
                        $updates[] = ['pk' => $pkValue, 'values' => $newValues];
                    }
                }
                if (!$dryRun) {
                    foreach ($updates as $u) {
                        $setList = implode(', ', array_map(
                            static fn($c) => '`' . str_replace('`', '``', $c) . '` = ?',
                            array_keys($u['values']),
                        ));
                        $upd = $pdo->prepare("UPDATE $quoted SET $setList WHERE $quotedPk = ?");
                        $params = array_values($u['values']);
                        $params[] = $u['pk'];
                        $upd->execute($params);
                    }
                }
                $pdo->exec($dryRun ? 'ROLLBACK' : 'COMMIT');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }

            $nextAfter = $rowsScanned === $limit ? $lastPk : null;
            wrb_respond(
                $action,
                [
                    'rows_scanned' => $rowsScanned,
                    'rows_changed' => $rowsChanged,
                    'cells_changed' => $cellsChanged,
                    'replacements' => $stats['replacements'],
                    'skipped_serialized_objects' => $stats['skipped_serialized_objects'],
                    'skipped_invalid_serialized' => $stats['skipped_invalid_serialized'],
                    'next_after' => $nextAfter === null ? null : (string) $nextAfter,
                    'dry_run' => $dryRun,
                    'affected' => $rowsChanged,
                ],
                [
                    'table' => $table,
                    // I8 : jamais le texte de search/replace en clair dans le journal, seulement
                    // empreinte + longueur (comme pour le SQL, cf. wrb_sql_log_fields).
                    'search_sha256' => hash('sha256', $search),
                    'search_length' => mb_strlen($search),
                    'replace_sha256' => hash('sha256', $replace),
                    'replace_length' => mb_strlen($replace),
                    'rows_scanned' => $rowsScanned,
                    'rows_changed' => $rowsChanged,
                ],
                $start,
            );
            break;

        case 'option.get':
            $name = (string) ($p['name'] ?? '');
            if ($name === '') wrb_fail($action, 'nom d\'option requis', 400);
            $prefix = (string) WRB_CONFIG['table_prefix'];
            if (!preg_match('/^[A-Za-z0-9_]+$/', $prefix)) wrb_fail($action, 'préfixe de table invalide', 500);
            $table = '`' . $prefix . 'options`';
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            try {
                $pdo->exec('START TRANSACTION READ ONLY');
                $stmt = $pdo->prepare("SELECT option_value, autoload FROM $table WHERE option_name = ? LIMIT 1");
                $stmt->execute([$name]);
                $row = $stmt->fetch(PDO::FETCH_ASSOC);
                $pdo->exec('ROLLBACK');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            if ($row === false) {
                wrb_respond($action, ['found' => false], ['option' => $name], $start);
            }
            $raw = (string) $row['option_value'];
            if (strlen($raw) > 2 * 1024 * 1024) {
                wrb_respond(
                    $action,
                    ['found' => true, 'truncated' => true, 'bytes' => strlen($raw), 'serialized' => wrb_is_serialized($raw)],
                    ['option' => $name],
                    $start,
                );
            }
            [$value, $decoded, $serialized] = wrb_option_decode($raw);
            wrb_respond(
                $action,
                ['found' => true, 'value' => $value, 'serialized' => $serialized, 'decoded' => $decoded, 'autoload' => $row['autoload']],
                ['option' => $name],
                $start,
            );
            break;

        case 'option.set':
            if (!WRB_CONFIG['allow_write']) wrb_fail($action, 'écriture désactivée pour cet environnement', 400);
            $confirm = (string) ($p['confirm'] ?? '');
            if ($confirm !== WRB_CONFIG['env']) {
                wrb_fail($action, "confirmation invalide : confirm doit être le nom de l'environnement", 400);
            }
            $name = (string) ($p['name'] ?? '');
            if ($name === '') wrb_fail($action, 'nom d\'option requis', 400);
            if (!array_key_exists('value', $p)) wrb_fail($action, 'value requise', 400);
            $create = (bool) ($p['create'] ?? false);
            $dryRun = !array_key_exists('dry_run', $p) || (bool) $p['dry_run'];
            $prefix = (string) WRB_CONFIG['table_prefix'];
            if (!preg_match('/^[A-Za-z0-9_]+$/', $prefix)) wrb_fail($action, 'préfixe de table invalide', 500);
            $table = '`' . $prefix . 'options`';
            $pdo = wrb_pdo();
            wrb_set_statement_timeout($pdo, 15);
            if ($dryRun) {
                // Aucune écriture, même sur moteur MyISAM (I5) : SELECT seul en lecture seule, puis ROLLBACK no-op.
                try {
                    $pdo->exec('START TRANSACTION READ ONLY');
                    $stmt = $pdo->prepare("SELECT option_value FROM $table WHERE option_name = ? LIMIT 1");
                    $stmt->execute([$name]);
                    $existing = $stmt->fetch(PDO::FETCH_ASSOC);
                    $pdo->exec('ROLLBACK');
                } catch (Throwable $e) {
                    @$pdo->exec('ROLLBACK');
                    wrb_fail($action, wrb_pdo_error_message($e), 400);
                }
                if ($existing === false && !$create) {
                    wrb_fail($action, "option « $name » inconnue ; passez create=true pour la créer", 400);
                }
                $previousSerialized = false;
                if ($existing !== false) {
                    $previousSerialized = wrb_is_serialized((string) $existing['option_value']);
                    if ($previousSerialized) {
                        [, $decodedOk] = wrb_option_decode((string) $existing['option_value']);
                        if (!$decodedOk) {
                            wrb_fail($action, "option « $name » contient une valeur sérialisée non ré-encodable (objet), refus", 400);
                        }
                    }
                }
                $stored = wrb_option_encode($p['value'], is_array($p['value']) || $previousSerialized);
                if ($existing === false) {
                    $wouldAffect = 1;
                    $opType = 'insert';
                } else {
                    $wouldAffect = ($stored === (string) $existing['option_value']) ? 0 : 1;
                    $opType = 'update';
                }
                wrb_respond(
                    $action,
                    ['dry_run' => true, 'would_affect' => $wouldAffect, 'previous_serialized' => $previousSerialized, 'op' => $opType],
                    ['option' => $name],
                    $start,
                );
            }
            try {
                $pdo->exec('START TRANSACTION');
                $stmt = $pdo->prepare("SELECT option_value FROM $table WHERE option_name = ? LIMIT 1");
                $stmt->execute([$name]);
                $existing = $stmt->fetch(PDO::FETCH_ASSOC);
                if ($existing === false && !$create) {
                    $pdo->exec('ROLLBACK');
                    wrb_fail($action, "option « $name » inconnue ; passez create=true pour la créer", 400);
                }
                $previousSerialized = false;
                if ($existing !== false) {
                    $previousSerialized = wrb_is_serialized((string) $existing['option_value']);
                    if ($previousSerialized) {
                        [, $decodedOk] = wrb_option_decode((string) $existing['option_value']);
                        if (!$decodedOk) {
                            $pdo->exec('ROLLBACK');
                            wrb_fail($action, "option « $name » contient une valeur sérialisée non ré-encodable (objet), refus", 400);
                        }
                    }
                }
                $stored = wrb_option_encode($p['value'], is_array($p['value']) || $previousSerialized);
                if ($existing === false) {
                    $ins = $pdo->prepare("INSERT INTO $table (option_name, option_value, autoload) VALUES (?, ?, 'no')");
                    $ins->execute([$name, $stored]);
                    $affected = $ins->rowCount();
                } else {
                    $upd = $pdo->prepare("UPDATE $table SET option_value = ? WHERE option_name = ?");
                    $upd->execute([$stored, $name]);
                    $affected = $upd->rowCount();
                }
                $pdo->exec('COMMIT');
            } catch (Throwable $e) {
                @$pdo->exec('ROLLBACK');
                wrb_fail($action, wrb_pdo_error_message($e), 400);
            }
            wrb_respond(
                $action,
                ['affected' => $affected, 'dry_run' => false, 'previous_serialized' => $previousSerialized],
                ['option' => $name],
                $start,
            );
            break;

        default:
            wrb_fail($action, 'action inconnue', 400);
    }
} catch (Throwable $e) {
    wrb_fail($action, 'erreur interne', 500);
}
