#!/bin/sh
set -eu

AUTH_DIR=/data/auth
TOKEN_FILE="$AUTH_DIR/mcp-token"

mkdir -p "$AUTH_DIR"
chmod 0700 "$AUTH_DIR"
umask 077

if [ ! -s "$TOKEN_FILE" ]; then
  tmp_token="$TOKEN_FILE.tmp.$$"
  openssl rand -hex 32 > "$tmp_token"
  chmod 0600 "$tmp_token"
  mv "$tmp_token" "$TOKEN_FILE"
fi

if ! grep -Eq '^[a-fA-F0-9]{64}$' "$TOKEN_FILE"; then
  echo '[docker] MCP bearer token file must contain exactly 64 hex characters' >&2
  exit 1
fi

chmod 0600 "$TOKEN_FILE"
echo '[docker] MCP bearer token is provisioned in the persistent data volume'
