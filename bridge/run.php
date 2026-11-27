<?php
// Noyau wp_run : second point d'entrée (I10), seul habilité à charger WordPress.
// Toutes les vérifications liées au script (nom, emplacement, empreinte) sont faites
// avant tout chargement de WordPress, pour ne jamais exposer wp-load.php à une requête refusée.

$p = wrb_authenticate();

if ($p['action'] !== 'wp.run') {
    wrb_fail($p['action'], 'action inconnue');
}

if (!WRB_CONFIG['allow_run']) {
    wrb_fail('wp.run', 'wp_run désactivé pour cet environnement');
}

$confirm = $p['confirm'] ?? null;
if (!is_string($confirm) || $confirm !== WRB_CONFIG['env']) {
    wrb_fail('wp.run', 'confirmation manquante ou incorrecte');
}

$script = $p['script'] ?? null;
if (!is_string($script) || !preg_match('/^[A-Za-z0-9._-]+\.php$/', $script)) {
    wrb_fail('wp.run', 'nom de script invalide');
}

$scriptsDir = realpath(wrb_private('scripts'));
$scriptPath = $scriptsDir === false ? false : realpath($scriptsDir . '/' . $script);
if ($scriptsDir === false || $scriptPath === false
    || strncmp($scriptPath, $scriptsDir . DIRECTORY_SEPARATOR, strlen($scriptsDir) + 1) !== 0) {
    wrb_fail('wp.run', 'script introuvable');
}

$sha256 = $p['sha256'] ?? null;
if (!is_string($sha256) || !preg_match('/^[0-9a-f]{64}$/', $sha256)) {
    wrb_fail('wp.run', 'empreinte sha256 invalide');
}
if (!hash_equals(hash_file('sha256', $scriptPath), $sha256)) {
    wrb_fail('wp.run', 'empreinte sha256 ne correspond pas au script');
}

// I9 : toute fin anormale après ce point (fatale, exception non attrapée, exit/die pendant
// wp-load.php ou le script) est journalisée et renvoyée en JSON au lieu d'un 500 nu.
$GLOBALS['wrb_abnormal'] = ['script' => $script, 'sha256' => $sha256, 'start' => microtime(true)];
set_exception_handler(static function (Throwable $e): void {
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    wrb_fail('wp.run', 'exception pendant le chargement de WordPress : ' . $e->getMessage(), 500);
});
register_shutdown_function(static function (): void {
    $ctx = $GLOBALS['wrb_abnormal'] ?? null;
    if ($ctx === null) {
        return; // wrb_json() a déjà répondu
    }
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    $err = error_get_last();
    $fatal = $err !== null && in_array($err['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR], true);
    $message = $fatal
        ? 'erreur fatale : ' . $err['message'] . ' (' . basename($err['file']) . ':' . $err['line'] . ')'
        : 'arrêt prématuré (exit/die) pendant wp-load.php ou le script';
    $elapsed = (int) round((microtime(true) - $ctx['start']) * 1000);
    $message = wrb_clean($message);
    wrb_log(['event' => 'error', 'action' => 'wp.run', 'script' => $ctx['script'], 'sha256' => $ctx['sha256'],
        'error' => $message, 'elapsed_ms' => $elapsed]);
    wrb_json(['ok' => false, 'action' => 'wp.run', 'error' => $message], 500);
});

// Constante et shim WP_CLI, posés avant le chargement de WordPress (une classe et une constante
// de même nom peuvent coexister en PHP : c'est ce que fait le vrai WP-CLI).
define('WP_CLI', true);

/** Signal interne de WP_CLI::error() : arrête le script sans dupliquer son message dans la sortie. */
final class WRB_RunHalt extends RuntimeException
{
}

final class WP_CLI
{
    /** @var string[] */
    public static array $output = [];
    public static string $status = 'success';

    public static function log(string $message): void
    {
        wrb_run_flush_echo();
        self::$output[] = $message;
    }

    public static function warning(string $message): void
    {
        wrb_run_flush_echo();
        self::$output[] = $message;
    }

    public static function success(string $message): void
    {
        wrb_run_flush_echo();
        self::$output[] = $message;
    }

    public static function error(string $message): never
    {
        wrb_run_flush_echo();
        self::$output[] = $message;
        self::$status = 'error';
        throw new WRB_RunHalt($message);
    }

    /** @param mixed ...$args */
    public static function runcommand(...$args): never
    {
        throw new RuntimeException('WP_CLI::runcommand() non pris en charge');
    }

    // Enregistrements faits par les extensions au chargement de WordPress (Yoast, ACF…) quand
    // WP_CLI est défini : sans exécutable wp, il n'y a rien à enregistrer, donc sans effet.
    /** @param mixed ...$args */
    public static function add_command(...$args): bool
    {
        return true;
    }

    /** @param mixed ...$args */
    public static function add_hook(...$args): void
    {
    }

    /** @param mixed ...$args */
    public static function add_wp_hook(...$args): void
    {
    }

    /** @param mixed[] $args */
    public static function __callStatic(string $name, array $args): never
    {
        throw new RuntimeException("WP_CLI::{$name}() non pris en charge");
    }
}

// Classe parente des commandes WP-CLI : des extensions (Redirection…) en héritent au chargement.
abstract class WP_CLI_Command
{
}

/** Déplace tout texte déjà envoyé par echo (depuis le dernier appel) dans la sortie capturée, pour préserver l'ordre. */
function wrb_run_flush_echo(): void
{
    $buf = ob_get_contents();
    if ($buf === false || $buf === '') {
        return;
    }
    ob_clean();
    foreach (preg_split('/\r\n|\r|\n/', rtrim($buf, "\n")) as $line) {
        if ($line !== '') {
            WP_CLI::$output[] = $line;
        }
    }
}

/** Inclut le script dans une portée de fonction dédiée : seules $wrb_script_path et $args y sont visibles. */
function wrb_run_include(string $wrb_script_path, array $args): void
{
    require $wrb_script_path;
}

$defines = $p['defines'] ?? [];
if (!is_array($defines)) {
    wrb_fail('wp.run', 'defines invalide');
}
foreach ($defines as $name => $value) {
    if (!is_string($name) || !preg_match('/^[A-Z][A-Z0-9_]*$/', $name)) {
        wrb_fail('wp.run', "nom de constante invalide : {$name}");
    }
    if (!is_scalar($value)) {
        wrb_fail('wp.run', "valeur de constante invalide pour {$name}");
    }
    if (defined($name)) {
        wrb_fail('wp.run', "constante déjà définie : {$name}");
    }
    define($name, $value);
}

$loader = rtrim(wrb_path('web_root'), '/') . '/wp-load.php';
if (!is_file($loader)) {
    wrb_fail('wp.run', 'wp-load.php introuvable');
}
require $loader;

$login = $p['user'] ?? null;
if ($login !== null) {
    if (!is_string($login) || $login === '') {
        wrb_fail('wp.run', 'utilisateur invalide');
    }
    $user = get_user_by('login', $login);
    if ($user === false) {
        wrb_fail('wp.run', "utilisateur inconnu : {$login}");
    }
    wp_set_current_user($user->ID);
}

$rawArgs = $p['args'] ?? [];
if (!is_array($rawArgs)) {
    wrb_fail('wp.run', 'args invalide');
}
$args = [];
foreach ($rawArgs as $a) {
    if (!is_scalar($a)) {
        wrb_fail('wp.run', 'argument invalide');
    }
    $args[] = (string) $a;
}

if (function_exists('set_time_limit')) {
    @set_time_limit(0);
}
if (function_exists('ignore_user_abort')) {
    ignore_user_abort(true);
}

$obLevel = ob_get_level();
$start = microtime(true);
ob_start();
try {
    wrb_run_include($scriptPath, $args);
} catch (Throwable $e) {
    WP_CLI::$status = 'error';
    if (!($e instanceof WRB_RunHalt)) {
        WP_CLI::$output[] = $e->getMessage();
    }
} finally {
    wrb_run_flush_echo();
    while (ob_get_level() > $obLevel) {
        ob_end_clean();
    }
}
$elapsed = (int) round((microtime(true) - $start) * 1000);

$output = array_map('wrb_clean', WP_CLI::$output);

wrb_log([
    'event' => 'run',
    'action' => 'wp.run',
    'script' => $script,
    'sha256' => $sha256,
    'args' => $args,
    'status' => WP_CLI::$status,
    'elapsed_ms' => $elapsed,
]);

wrb_json([
    'ok' => true,
    'action' => 'wp.run',
    'output' => $output,
    'status' => WP_CLI::$status,
    'elapsed_ms' => $elapsed,
]);
