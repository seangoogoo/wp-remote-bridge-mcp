<?php
// Faux wp-load.php minimal pour tests/run.php.test.ts : juste assez de WordPress simulé
// pour exercer get_user_by()/wp_set_current_user()/get_current_user_id() depuis bridge/run.php.

if (!defined('ABSPATH')) {
    define('ABSPATH', __DIR__ . '/');
}

$GLOBALS['wrb_fixture_calls'] = [];
$GLOBALS['wrb_fixture_current_user_id'] = 0;

// Comme Yoast, ACF, Kadence… : des extensions enregistrent leurs commandes WP-CLI au chargement.
if (defined('WP_CLI') && WP_CLI) {
    WP_CLI::add_command('fixture', 'Fixture_Command');
    WP_CLI::add_hook('after_wp_load', static function (): void {
    });
    WP_CLI::add_wp_hook('init', static function (): void {
    });
}

// Erreur d'une extension au chargement (tests I9 de run.php), déclenchée par `defines`.
if (defined('WRB_FIXTURE_THROW_ON_LOAD')) {
    throw new RuntimeException('extension cassée au chargement');
}

/** Seul utilisateur connu du faux WordPress. */
function wrb_fixture_users(): array
{
    return [
        'admin' => (object) ['ID' => 7, 'user_login' => 'admin'],
    ];
}

function get_user_by(string $field, string $value)
{
    $GLOBALS['wrb_fixture_calls'][] = ['get_user_by', $field, $value];
    if ($field !== 'login') {
        return false;
    }
    return wrb_fixture_users()[$value] ?? false;
}

function wp_set_current_user(int $id)
{
    $GLOBALS['wrb_fixture_calls'][] = ['wp_set_current_user', $id];
    $GLOBALS['wrb_fixture_current_user_id'] = $id;
    return $id;
}

function get_current_user_id(): int
{
    return $GLOBALS['wrb_fixture_current_user_id'];
}
