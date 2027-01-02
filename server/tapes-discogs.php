<?php
// Discogs proxy for the cassette J-card creator (tapes.yilmazk.com).
//
// Discogs only answers database searches that carry a token. This file keeps
// the site owner's token on the server and adds it to two kinds of request:
//
//   GET tapes-discogs.php?q=<query>[&format=Cassette]  -> /database/search
//   GET tapes-discogs.php?release=<numeric id>         -> /releases/<id>
//
// Anything else is refused. It runs on a server with its own IP address
// because Discogs limits requests per address, and the address Cloudflare
// Workers share is usually over that limit.
//
// It needs no WordPress code, no database and no web server settings. The
// token is never in this file: install.sh puts it outside the web folder.

const TOKEN_FILE = '/etc/tapes-discogs/token';
const CACHE_DIR = '/var/cache/tapes-discogs';
const ALLOWED_ORIGIN = 'https://tapes.yilmazk.com';
const USER_AGENT = 'CassetteJCardCreator/1.0 +https://tapes.yilmazk.com';
// Discogs' API terms don't allow showing content that is more than six hours
// old, so the copy here plus the browser's copy has to stay well under that.
const SEARCH_TTL = 3600;      // 1 hour
const RELEASE_TTL = 14400;    // 4 hours
const BROWSER_TTL = 300;      // 5 minutes
const MAX_QUERY = 200;        // bytes
const PER_MINUTE = 50;        // Discogs allows 60 a minute with a token

ini_set('display_errors', '0');

function reply(int $status, string $body, string $cache = 'no-store'): void {
    http_response_code($status);
    header('Content-Type: application/json');
    header('X-Content-Type-Options: nosniff');
    header("Cache-Control: $cache");
    echo $body;
    exit;
}

function fail(int $status, string $message): void {
    reply($status, json_encode(['error' => $message]));
}

// Counts requests to Discogs in the current minute. False once over the cap.
function underLimit(): bool {
    $f = @fopen(CACHE_DIR . '/minute', 'c+');
    if (!$f || !flock($f, LOCK_EX)) return false;
    [$minute, $count] = array_map('intval', explode(' ', (stream_get_contents($f) ?: '0 0') . ' 0'));
    $now = intdiv(time(), 60);
    if ($minute !== $now) $count = 0;
    $ok = $count < PER_MINUTE;
    if ($ok) {
        ftruncate($f, 0);
        rewind($f);
        fwrite($f, $now . ' ' . ($count + 1));
    }
    fclose($f);
    return $ok;
}

// Removes copies that are too old to show, so the folder stays small.
function prune(): void {
    foreach (glob(CACHE_DIR . '/*.json') ?: [] as $file) {
        if (@filemtime($file) < time() - RELEASE_TTL) @unlink($file);
    }
}

header('Vary: Origin');
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
// Only the site itself may use the token. (A non-browser client can fake this
// header; the saved copies and the per-minute cap bound the damage.)
if ($origin !== ALLOWED_ORIGIN) fail(403, 'origin not allowed');
header('Access-Control-Allow-Origin: ' . ALLOWED_ORIGIN);

$method = $_SERVER['REQUEST_METHOD'] ?? '';
if ($method === 'OPTIONS') {
    header('Access-Control-Allow-Methods: GET');
    header('Access-Control-Max-Age: 86400');
    http_response_code(204);
    exit;
}
if ($method !== 'GET') fail(405, 'method not allowed');

$q = $_GET['q'] ?? null;
$release = $_GET['release'] ?? null;
if (is_string($release) && preg_match('/^\d{1,12}$/D', $release)) {
    $upstream = "https://api.discogs.com/releases/$release";
    $ttl = RELEASE_TTL;
} elseif ($release === null && is_string($q)) {
    $q = trim($q);
    if ($q === '' || strlen($q) > MAX_QUERY) fail(400, 'bad query');
    $params = ['q' => $q, 'type' => 'release', 'per_page' => '12'];
    // only the one format filter the site uses
    if (($_GET['format'] ?? '') === 'Cassette') $params['format'] = 'Cassette';
    $upstream = 'https://api.discogs.com/database/search?' . http_build_query($params);
    $ttl = SEARCH_TTL;
} else {
    fail(404, 'not found');
}

$browserCache = 'private, max-age=' . BROWSER_TTL;
$copy = CACHE_DIR . '/' . hash('sha256', $upstream) . '.json';
if (@filemtime($copy) > time() - $ttl) {
    $body = @file_get_contents($copy);
    if ($body) reply(200, $body, $browserCache);
}

$token = trim((string) @file_get_contents(TOKEN_FILE));
if ($token === '') fail(500, 'proxy has no Discogs token');
if (!function_exists('curl_init')) fail(500, 'php-curl is missing');
if (!underLimit()) fail(429, 'busy, try again in a minute');

$ch = curl_init($upstream);
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_FOLLOWLOCATION => false,
    CURLOPT_CONNECTTIMEOUT => 5,
    CURLOPT_TIMEOUT => 12,
    CURLOPT_USERAGENT => USER_AGENT,
    CURLOPT_HTTPHEADER => ['Accept: application/json', "Authorization: Discogs token=$token"],
]);
$body = curl_exec($ch);
$status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);

if (!is_string($body) || $status < 200) fail(502, 'Discogs did not answer');
if ($status !== 200) fail($status, 'Discogs refused the request');

$tmp = @tempnam(CACHE_DIR, 'new');
if ($tmp && @file_put_contents($tmp, $body) !== false) @rename($tmp, $copy);
if (random_int(1, 50) === 1) prune();
reply(200, $body, $browserCache);
