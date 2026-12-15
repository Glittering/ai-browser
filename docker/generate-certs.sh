#!/bin/sh
set -eu

TLS_DIR="${AI_BROWSER_TLS_DIR:-/data/tls}"
mkdir -p "$TLS_DIR"
chmod 0700 "$TLS_DIR"

# One stable local root CA per Docker volume. Only ca.crt is made available to
# the web client; ca.key never leaves the persistent private TLS directory.
if [ ! -s "$TLS_DIR/ca.key" ] || [ ! -s "$TLS_DIR/ca.crt" ]; then
  rm -f "$TLS_DIR/ca.key" "$TLS_DIR/ca.crt"
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3650 \
    -keyout "$TLS_DIR/ca.key" \
    -out "$TLS_DIR/ca.crt" \
    -subj "/CN=AI Browser Home CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash"
  chmod 0600 "$TLS_DIR/ca.key"
  chmod 0644 "$TLS_DIR/ca.crt"
fi

# Compose bridge networking hides host interfaces. The one public LAN IPv4
# address is supplied once in .env and must match the URL opened by the user.
PUBLIC_HOST="${AI_BROWSER_PUBLIC_HOST:?Set AI_BROWSER_PUBLIC_HOST to the NAS LAN IPv4 address}"
if ! printf '%s\n' "$PUBLIC_HOST" | awk -F. 'BEGIN { valid = 1 } NF != 4 { valid = 0 } { for (i = 1; i <= NF; i++) if ($i !~ /^[0-9]+$/ || $i + 0 > 255) valid = 0 } END { exit !valid }'; then
  echo "[docker] AI_BROWSER_PUBLIC_HOST must be an IPv4 address, got: $PUBLIC_HOST" >&2
  exit 2
fi
TMP_EXT="$TLS_DIR/server.ext.tmp"
{
  echo '[server_cert]'
  echo 'basicConstraints=critical,CA:FALSE'
  echo 'keyUsage=critical,digitalSignature,keyEncipherment'
  echo 'extendedKeyUsage=serverAuth'
  echo 'subjectKeyIdentifier=hash'
  echo 'authorityKeyIdentifier=keyid,issuer'
  echo 'subjectAltName=@alt_names'
  echo '[alt_names]'
  echo 'DNS.1=localhost'
  echo 'IP.1=127.0.0.1'
  printf 'IP.2=%s\n' "$PUBLIC_HOST"
} > "$TMP_EXT"

rm -f "$TLS_DIR/server.key" "$TLS_DIR/server.csr" "$TLS_DIR/server.crt"
openssl req -new -newkey rsa:2048 -nodes -sha256 \
  -keyout "$TLS_DIR/server.key" \
  -out "$TLS_DIR/server.csr" \
  -subj "/CN=AI Browser Remote Desktop"
openssl x509 -req -sha256 -days 397 \
  -in "$TLS_DIR/server.csr" \
  -CA "$TLS_DIR/ca.crt" \
  -CAkey "$TLS_DIR/ca.key" \
  -CAcreateserial \
  -out "$TLS_DIR/server.crt" \
  -extfile "$TMP_EXT" \
  -extensions server_cert

chmod 0600 "$TLS_DIR/server.key"
chmod 0644 "$TLS_DIR/server.crt"
rm -f "$TLS_DIR/server.csr" "$TMP_EXT" "$TLS_DIR/ca.srl"
