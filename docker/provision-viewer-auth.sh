#!/bin/sh
set -eu

TLS_DIR="${AI_BROWSER_TLS_DIR:-/data/tls}"
VIEWER_PASSWORD_FILE="$TLS_DIR/viewer-password"
KASM_PASSWORD_FILE="$TLS_DIR/kasmvnc-passwd"
CONFIGURED_PASSWORD_FILE="${AI_BROWSER_VIEWER_PASSWORD_FILE:-}"
CONFIGURED_PASSWORD="${AI_BROWSER_VIEWER_PASSWORD:-}"

mkdir -p "$TLS_DIR"
chmod 0700 "$TLS_DIR"
umask 077

# Explicit configuration wins; otherwise keep the persisted password. Generate
# a random password only on the first boot when no password was configured.
if [ -n "$CONFIGURED_PASSWORD_FILE" ]; then
  [ -f "$CONFIGURED_PASSWORD_FILE" ] && [ -r "$CONFIGURED_PASSWORD_FILE" ] || {
    echo "[docker] configured Viewer password file is missing or unreadable: $CONFIGURED_PASSWORD_FILE" >&2
    exit 1
  }
  password="$(cat "$CONFIGURED_PASSWORD_FILE")"
  [ -n "$password" ] || {
    echo "[docker] configured Viewer password file is empty" >&2
    exit 1
  }
  password_source="file"
elif [ -n "$CONFIGURED_PASSWORD" ]; then
  password="$CONFIGURED_PASSWORD"
  password_source="environment"
elif [ -s "$VIEWER_PASSWORD_FILE" ]; then
  password="$(cat "$VIEWER_PASSWORD_FILE")"
  password_source="persistent"
else
  password="$(openssl rand -hex 32)"
  password_source="generated"
fi

case "$password" in
  *'
'*)
    echo '[docker] Viewer password must be a single line' >&2
    unset password
    exit 1
    ;;
esac
password_without_cr="$(printf '%s' "$password" | tr -d '\r')"
[ "$password" = "$password_without_cr" ] || {
  echo '[docker] Viewer password must not contain carriage returns' >&2
  unset password password_without_cr
  exit 1
}
unset password_without_cr

password_length="$(printf '%s' "$password" | wc -c | tr -d ' ')"
[ "$password_length" -ge 12 ] || {
  echo '[docker] Viewer password must contain at least 12 bytes' >&2
  unset password
  exit 1
}

# Persist the selected value atomically. A password supplied via env/file is
# copied into the private data volume so subsequent restarts remain stable.
tmp_password="$VIEWER_PASSWORD_FILE.tmp.$$"
printf '%s\n' "$password" > "$tmp_password"
chmod 0600 "$tmp_password"
mv "$tmp_password" "$VIEWER_PASSWORD_FILE"

# Rebuild the KasmVNC hash every start. This makes a changed configured
# password effective immediately on container recreation instead of retaining
# an old kasmvnc-passwd hash.
tmp_hash="$KASM_PASSWORD_FILE.tmp.$$"
if ! printf '%s\n%s\n' "$password" "$password" | kasmvncpasswd -u ai-browser -wo "$tmp_hash"; then
  rm -f "$tmp_hash"
  unset password
  echo '[docker] failed to provision KasmVNC Basic Auth credentials' >&2
  exit 1
fi
if [ "$password_source" = "generated" ]; then
  generated_password="$password"
fi
unset password
if [ -n "${generated_password:-}" ]; then
  printf '[docker] one-time Viewer login password (first initialization only): %s\n' "$generated_password"
  unset generated_password
fi
chmod 0600 "$tmp_hash"
mv "$tmp_hash" "$KASM_PASSWORD_FILE"
chmod 0600 "$VIEWER_PASSWORD_FILE" "$KASM_PASSWORD_FILE"

# KasmVNC 1.5.2's server wrapper checks $HOME/.kasmpasswd before loading
# YAML settings. Keep that early bootstrap check pointed at the persisted file.
if [ -e "$HOME/.kasmpasswd" ] && [ ! -L "$HOME/.kasmpasswd" ]; then
  backup="$HOME/.kasmpasswd.pre-persistent-auth.$$"
  mv "$HOME/.kasmpasswd" "$backup"
fi
if [ -L "$HOME/.kasmpasswd" ]; then
  [ "$(readlink "$HOME/.kasmpasswd")" = "$KASM_PASSWORD_FILE" ] || {
    rm -f "$HOME/.kasmpasswd"
    ln -s "$KASM_PASSWORD_FILE" "$HOME/.kasmpasswd"
  }
else
  ln -s "$KASM_PASSWORD_FILE" "$HOME/.kasmpasswd"
fi

echo "[docker] HTTPS Basic Auth credentials are provisioned (source: $password_source)"
