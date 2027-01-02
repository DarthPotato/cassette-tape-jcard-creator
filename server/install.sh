#!/bin/bash
# Installs tapes-discogs.php on the server that runs yilmazk.com.
#
# It first checks that Discogs answers this server, and changes nothing if
# not. Then it asks for the Discogs token (hidden while you paste it), checks
# it with Discogs, and adds:
#   <web folder>/tapes-discogs.php   the proxy itself
#   /etc/tapes-discogs/token         the token, outside the web folder
#   /var/cache/tapes-discogs/        answers kept for up to four hours
# WordPress and the Apache settings are left alone. To undo it all:
#   sudo bash install.sh remove
set -euo pipefail

SITE=https://yilmazk.com
ORIGIN=https://tapes.yilmazk.com
SOURCE=https://raw.githubusercontent.com/DarthPotato/cassette-tape-jcard-creator/discogs-server/server/tapes-discogs.php
AGENT='CassetteJCardCreator/1.0 +https://tapes.yilmazk.com'
CONF=/etc/tapes-discogs
CACHE=/var/cache/tapes-discogs
WEB_USER=www-data

stop() { printf '\nSTOPPED: %s\n' "$1" >&2; exit 1; }

[ "$(id -u)" = 0 ] || stop 'run this with sudo in front.'

# --- the web folder: the one Apache serves that has WordPress in it ---------
if [ -n "${WEB_DIR:-}" ]; then
  [ -d "$WEB_DIR" ] || stop "there is no folder $WEB_DIR."
else
  found=()
  while IFS= read -r dir; do
    if [ -d "$dir/wp-includes" ]; then found+=("$dir"); fi
  done < <(cat /etc/apache2/sites-enabled/* 2>/dev/null |
    sed -nE 's/^[[:space:]]*DocumentRoot[[:space:]]+"?([^"[:space:]]+)"?.*/\1/Ip' |
    sed 's:/*$::' | sort -u)
  if [ "${#found[@]}" -ne 1 ]; then
    stop "found ${#found[@]} WordPress folders (${found[*]:-none}), and it needs exactly one. Nothing was changed."
  fi
  WEB_DIR=${found[0]}
fi
echo "Web folder: $WEB_DIR"

if [ "${1:-}" = remove ]; then
  rm -f "$WEB_DIR/tapes-discogs.php" "$CONF/token"
  rm -rf /var/cache/tapes-discogs
  if [ -d "$CONF" ]; then rmdir "$CONF"; fi
  echo 'Removed. WordPress was not touched.'
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# --- 1. does Discogs answer this server at all? -----------------------------
# Discogs wants a token on every request, so without one a 401 ("sign in
# first") is the normal answer and means this server gets through.
echo 'Checking that Discogs answers this server...'
code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -A "$AGENT" https://api.discogs.com/releases/249504) || true
case $code in
  200 | 401) echo '  yes' ;;
  429) stop 'Discogs says "too many requests" to this server too. Nothing was changed.' ;;
  *) stop "Discogs answered with code $code. Nothing was changed." ;;
esac

# --- 2. the token -----------------------------------------------------------
token=
printf 'Paste your Discogs token and press Enter (nothing will show): '
IFS= read -rs token || true
echo
token=$(printf '%s' "$token" | tr -d '[:space:]')
[[ $token =~ ^[A-Za-z0-9]{20,80}$ ]] || stop "that doesn't look like a Discogs token. Nothing was changed."
# The header goes in through a pipe, so the token never shows in a process list.
code=$(printf 'header = "Authorization: Discogs token=%s"\n' "$token" |
  curl -s -m 20 -K - -o /dev/null -w '%{http_code}' -A "$AGENT" \
    'https://api.discogs.com/database/search?q=rumours&type=release&per_page=1') || true
case $code in
  200) echo 'Discogs accepts the token.' ;;
  401 | 403) stop 'Discogs does not accept that token. Nothing was changed.' ;;
  *) stop "Discogs answered with code $code when given the token. Nothing was changed." ;;
esac

# --- 3. the files -----------------------------------------------------------
curl -fsS -m 30 -o "$work/tapes-discogs.php" "$SOURCE" || stop "couldn't download the PHP file. Nothing was changed."
head -n 1 "$work/tapes-discogs.php" | grep -q '^<?php' || stop 'the download is not the PHP file. Nothing was changed.'

install -d -o root -g "$WEB_USER" -m 750 "$CONF"
install -o root -g "$WEB_USER" -m 640 /dev/null "$CONF/token"
printf '%s\n' "$token" > "$CONF/token"
unset token
install -d -o "$WEB_USER" -g "$WEB_USER" -m 750 "$CACHE"
install -o root -g root -m 644 "$work/tapes-discogs.php" "$WEB_DIR/tapes-discogs.php"

# --- 4. a real search, the way tapes will ask -------------------------------
echo 'Trying a real search through your site...'
code=$(curl -s -m 30 -o "$work/out" -w '%{http_code}' -H "Origin: $ORIGIN" \
  "$SITE/tapes-discogs.php?q=rumours&format=Cassette") || true
if [ "$code" = 200 ] && grep -q '"results"' "$work/out"; then
  printf '\nALL GOOD: your server can search Discogs for tapes.\n'
else
  printf '\nThe files are in place, but the test search answered with code %s:\n' "$code"
  head -c 300 "$work/out" 2>/dev/null || true
  echo
  exit 1
fi
