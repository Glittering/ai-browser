#!/bin/sh
set -eu

AUTH_DIR="${AI_BROWSER_AUTH_DIR:-/data/auth}"
ADMIN_TOKEN_FILE="${AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE:-$AUTH_DIR/viewer-admin-token}"

mkdir -p "$AUTH_DIR"
chmod 0700 "$AUTH_DIR"
umask 077

if [ ! -s "$ADMIN_TOKEN_FILE" ]; then
  tmp_token="$ADMIN_TOKEN_FILE.tmp.$$"
  openssl rand -hex 32 > "$tmp_token"
  chmod 0600 "$tmp_token"
  mv "$tmp_token" "$ADMIN_TOKEN_FILE"
fi

if ! grep -Eq '^[a-fA-F0-9]{64}$' "$ADMIN_TOKEN_FILE"; then
  echo '[docker] Viewer admin token file must contain exactly 64 hex characters' >&2
  exit 1
fi

chmod 0600 "$ADMIN_TOKEN_FILE"
echo '[docker] Viewer-only management credential is provisioned in the persistent data volume'
