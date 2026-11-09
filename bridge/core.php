<?php
// Noyau commun de bridge.php et run.php. Concaténé dans chaque point d'entrée par src/bridge/render.ts :
// chaque fichier déposé reste autonome (I10). Ne contient que des déclarations ; rien ne s'exécute ici.
// Attend la constante WRB_CONFIG (tableau) définie par le rendu :
//   version, env, private_dir (absolu ou relatif à __DIR__), web_root (idem),
//   db: ['mode' => 'wp-config'] | ['mode' => 'include', 'include' => chemin relatif à web_root, 'constants' => [name,user,password,host]],
//   secret: ['mode' => 'file'] (private_dir/secret) | ['mode' => 'env', 'name' => 'WRB_SECRET'] (après inclusion de db.include),
//   allow_write: bool, allow_run: bool.

const WRB_MAX_SKEW = 60;
const WRB_NONCE_TTL = 120;
const WRB_MAX_ENABLE = 8 * 3600;

/** Chemin absolu : les chemins relatifs de WRB_CONFIG partent du dossier du point d'entrée. */
function wrb_path(string $key): string
{
    $p = WRB_CONFIG[$key];
    return $p !== '' && $p[0] === '/' ? $p : __DIR__ . '/' . $p;
}

function wrb_private(string $rel = ''): string
{
    return rtrim(wrb_path('private_dir'), '/') . ($rel === '' ? '' : '/' . $rel);
}

/** Réponse JSON et fin. */
function wrb_json(array $data, int $status = 200): never
{
    $GLOBALS['wrb_abnormal'] = null; // réponse normale : pas de journal d'arrêt anormal (run.php)
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

/** 404 générique sans corps : pont désactivé ou requête non authentifiée (pas d'oracle pour un attaquant). */
function wrb_404(string $reason): never
{
    wrb_log(['event' => 'rejected', 'reason' => $reason]);
    http_response_code(404);
    exit;
}

/** Erreur authentifiée : renvoyée à l'appelant signé, nettoyée des secrets (I8). */
function wrb_fail(string $action, string $message, int $status = 400): never
{
    $message = wrb_clean($message);
    wrb_log(['event' => 'error', 'action' => $action, 'error' => $message]);
    wrb_json(['ok' => false, 'action' => $action, 'error' => $message], $status);
}

/** Valeurs sensibles connues, retirées de tout message sortant. */
function wrb_sensitive(?array $add = null): array
{
    static $values = [];
    if ($add !== null) {
        foreach ($add as $v) {
            if (is_string($v) && strlen($v) >= 3) $values[] = $v;
        }
    }
    return $values;
}

function wrb_clean(string $text): string
{
    foreach (wrb_sensitive() as $v) $text = str_replace($v, '***', $text);
    return $text;
}

/** Journal côté pont (I9), une ligne JSON par événement, hors racine web. */
function wrb_log(array $entry): void
{
    $dir = wrb_private('logs');
    if (!is_dir($dir)) @mkdir($dir, 0770, true);
    $entry = ['ts' => gmdate('c'), 'env' => WRB_CONFIG['env']] + $entry;
    $line = wrb_clean(json_encode($entry, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE));
    @file_put_contents($dir . '/wrb.log', $line . "\n", FILE_APPEND | LOCK_EX);
}

function wrb_enabled_until(): int
{
    $raw = @file_get_contents(wrb_private('enabled-until'));
    return $raw === false ? 0 : (int) trim($raw);
}

/** Inclut une seule fois le fichier de secrets du mode `include` (identifiants DB et, en mode env, secret HMAC). */
function wrb_include_secrets(): void
{
    static $done = false;
    if ($done || (WRB_CONFIG['db']['mode'] ?? '') !== 'include') return;
    $done = true;
    $file = rtrim(wrb_path('web_root'), '/') . '/' . WRB_CONFIG['db']['include'];
    if (!is_file($file)) wrb_404('secrets include missing');
    (static function () use ($file) { include $file; })();
}

/** Valeur d'une constante ou variable d'environnement définie par le fichier de secrets. */
function wrb_secret_value(string $name): ?string
{
    if (defined($name)) return (string) constant($name);
    $v = getenv($name);
    return $v === false ? null : $v;
}

function wrb_hmac_secret(): string
{
    $cfg = WRB_CONFIG['secret'];
    if ($cfg['mode'] === 'env') {
        wrb_include_secrets();
        $s = wrb_secret_value($cfg['name']);
    } else {
        $raw = @file_get_contents(wrb_private('secret'));
        $s = $raw === false ? null : trim($raw);
    }
    if ($s === null || !preg_match('/^[0-9a-f]{64}$/', $s)) wrb_404('hmac secret missing');
    wrb_sensitive([$s]);
    return $s;
}

/**
 * Vérifications communes à toute requête, dans cet ordre : méthode, kill switch, signature, horodatage, nonce.
 * Renvoie la charge utile décodée (tableau avec 'action').
 */
function wrb_authenticate(): array
{
    umask(0002); // fichiers créés par PHP inscriptibles par le groupe du compte SFTP
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') wrb_404('method');
    if (wrb_enabled_until() <= time()) wrb_404('disabled');

    $body = file_get_contents('php://input');
    $ts = $_SERVER['HTTP_X_WRB_TS'] ?? '';
    $nonce = $_SERVER['HTTP_X_WRB_NONCE'] ?? '';
    $sig = $_SERVER['HTTP_X_WRB_SIG'] ?? '';
    if (!ctype_digit($ts) || !preg_match('/^[0-9a-f]{32}$/', $nonce) || !preg_match('/^[0-9a-f]{64}$/', $sig)) wrb_404('headers');

    $expected = hash_hmac('sha256', $ts . "\n" . $nonce . "\n" . hash('sha256', $body), wrb_hmac_secret());
    if (!hash_equals($expected, $sig)) wrb_404('signature');
    if (abs(time() - (int) $ts) > WRB_MAX_SKEW) wrb_404('timestamp');

    $dir = wrb_private('nonces');
    if (!is_dir($dir) && !@mkdir($dir, 0770, true)) wrb_404('nonce store');
    foreach (glob($dir . '/*') ?: [] as $f) {
        if (@filemtime($f) < time() - WRB_NONCE_TTL) @unlink($f);
    }
    // 'x' : création exclusive, atomique ; échoue si le nonce a déjà été vu.
    $h = @fopen($dir . '/' . $nonce, 'x');
    if ($h === false) wrb_404('nonce replay');
    fclose($h);

    parse_str($body, $form);
    $json = isset($form['p']) && is_string($form['p']) ? base64_decode($form['p'], true) : false;
    $payload = $json === false ? null : json_decode($json, true);
    if (!is_array($payload) || !isset($payload['action']) || !is_string($payload['action'])) wrb_404('payload');
    return $payload;
}

/** Identifiants DB, jamais reçus du client. */
function wrb_db_credentials(): array
{
    $db = WRB_CONFIG['db'];
    if ($db['mode'] === 'include') {
        wrb_include_secrets();
        $c = [];
        foreach (['name', 'user', 'password', 'host'] as $k) {
            $v = wrb_secret_value($db['constants'][$k]);
            if ($v === null) wrb_fail('db', "identifiant DB absent : {$db['constants'][$k]}", 500);
            $c[$k] = $v;
        }
    } else {
        // Mode wp-config : lecture des define('DB_*', '<littéral>') sans exécuter wp-config.php.
        $src = @file_get_contents(rtrim(wrb_path('web_root'), '/') . '/wp-config.php');
        if ($src === false) wrb_fail('db', 'wp-config.php illisible', 500);
        $c = [];
        foreach (['name' => 'DB_NAME', 'user' => 'DB_USER', 'password' => 'DB_PASSWORD', 'host' => 'DB_HOST'] as $k => $const) {
            if (!preg_match('/define\s*\(\s*[\'"]' . $const . '[\'"]\s*,\s*([\'"])((?:\\\\.|(?!\1).)*)\1\s*\)/', $src, $m)) {
                wrb_fail('db', "$const n'est pas une chaîne littérale dans wp-config.php : utiliser le mode include", 500);
            }
            $c[$k] = stripcslashes($m[2]);
        }
    }
    wrb_sensitive([$c['password'], $c['user'], $c['host']]);
    return $c;
}

/** Connexion PDO (I2 : pas d'instructions multiples, vraies requêtes préparées). */
function wrb_pdo(): PDO
{
    static $pdo = null;
    if ($pdo instanceof PDO) return $pdo;
    $c = wrb_db_credentials();
    $host = $c['host'];
    $dsn = 'mysql:dbname=' . $c['name'] . ';charset=utf8mb4';
    if (str_contains($host, '/')) {
        [$h, $sock] = str_contains($host, ':') ? explode(':', $host, 2) : ['', $host];
        $dsn .= ';unix_socket=' . $sock;
    } elseif (preg_match('/^(.+):(\d+)$/', $host, $m)) {
        $dsn .= ';host=' . $m[1] . ';port=' . $m[2];
    } else {
        $dsn .= ';host=' . $host;
    }
    try {
        $pdo = new PDO($dsn, $c['user'], $c['password'], [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_EMULATE_PREPARES => false,
            PDO::MYSQL_ATTR_MULTI_STATEMENTS => false,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_NUM,
        ]);
    } catch (Throwable $e) {
        wrb_fail('db', 'connexion à la base impossible (code ' . $e->getCode() . ')', 500);
    }
    return $pdo;
}

function wrb_is_mariadb(PDO $pdo): bool
{
    return stripos((string) $pdo->getAttribute(PDO::ATTR_SERVER_VERSION), 'mariadb') !== false;
}
