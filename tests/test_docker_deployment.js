import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

describe('Docker desktop deployment contract', () => {
  it('uses exactly one init process and disables unsupported container GPU acceleration', () => {
    const dockerfile = read('Dockerfile');
    const compose = read('compose.yaml');
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/docker/entrypoint.sh"]');
    expect(compose).not.toMatch(/^\s+init:\s*true\s*$/m);
    expect(dockerfile).toMatch(/AI_BROWSER_GPU=off/);
    expect(compose).toContain('AI_BROWSER_GPU: "off"');
    expect(compose).toContain('AI_BROWSER_SANDBOX: "0"');
  });

  it('installs a pinned, checksum-verified KasmVNC build for amd64 and arm64', () => {
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('dpkg --print-architecture');
    expect(dockerfile).not.toContain('ARG TARGETARCH');
    expect(dockerfile).toContain('kasmvncserver_debian_bookworm_1.5.2_${KASM_ARCH}.deb');
    expect(dockerfile).toContain('5f4bfda43e89178782eac37ae463b1d95d16ac5e45da8b7989ec75404e764993');
    expect(dockerfile).toContain('b847429cbcf95736fdd5c3be682eea38cae4d689f012eec9c2d5f221b175d1c2');
    expect(dockerfile).toContain('sha256sum -c');
    for (const dependency of ['openbox', 'xdotool', 'fonts-noto-cjk', 'fonts-noto-color-emoji', 'openssl', 'xauth']) {
      expect(dockerfile).toMatch(new RegExp(`\\b${dependency}\\b`));
    }
    expect(dockerfile).not.toMatch(/\b(novnc|websockify|x11vnc|xvfb)\b/);
    expect(dockerfile).toContain('USER node');
  });

  it('publishes Viewer and authenticated MCP ports through Docker bridge while keeping browser control private', () => {
    const compose = read('compose.yaml');
    expect(compose).toMatch(/AI_BROWSER_WEB_PORT:-6080\}:6080/);
    expect(compose).toMatch(/AI_BROWSER_MCP_HOST_PORT:-9233\}:9233/);
    expect(compose).not.toContain('container_name:');
    expect(compose).toContain('AI_BROWSER_MCP_TRANSPORT: "http"');
    expect(compose).toContain('AI_BROWSER_MCP_BIND_HOST: "0.0.0.0"');
    expect(compose).toContain('AI_BROWSER_AGENT_SCOPE:');
    expect(compose).toContain('AI_BROWSER_PUBLIC_HOST:');
    expect(compose).not.toMatch(/(?:9223|5900):(?:9223|5900)/);
    expect(compose).toContain('AI_BROWSER_USER_DATA: /data/user-data');
    expect(compose).toContain('AI_BROWSER_DOWNLOAD_DIR: /data/downloads');
    expect(compose).toContain('AI_BROWSER_PORT: "9223"');
    expect(compose).toContain('AI_BROWSER_GPU: "off"');
    expect(compose).toContain('AI_BROWSER_SANDBOX: "0"');
    expect(compose).toContain('ai-browser-data:/data');
    expect(compose).toContain('docker/healthcheck.cjs');
    expect(compose).toContain('AI_BROWSER_MCP_TOKEN_FILE: /data/auth/mcp-token');
    expect(compose).toContain('AI_BROWSER_VIEWER_HOST_PORT:');
    expect(compose).toContain('AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE: /data/auth/viewer-admin-token');
    expect(compose).toContain('AI_BROWSER_VIEWER_PASSWORD:');
    expect(compose).toContain('AI_BROWSER_VIEWER_PASSWORD_FILE:');
    expect(compose).toContain('AI_BROWSER_TLS_CERT_FILE: /data/tls/server.crt');
  });

  it('uses a persistent local CA and a host-IP SAN certificate for a secure browser context', () => {
    const config = read('docker/kasmvnc.yaml');
    expect(config).toContain('protocol: http');
    expect(config).toContain('interface: 0.0.0.0');
    expect(config).toContain('websocket_port: 6080');
    expect(config).toContain('hw3d: false');
    expect(config).toContain('delay_between_operations: none');
    expect(config).toContain('primary_clipboard_enabled: true');
    expect(config).toContain('      - text/plain');
    expect(config).toContain('rate_limit: unlimited');
    expect(config).toContain('kasm_password_file: /data/tls/kasmvnc-passwd');
    expect(config).toContain('pem_certificate: /data/tls/server.crt');
    expect(config).toContain('pem_key: /data/tls/server.key');
    expect(config).toMatch(/require_ssl:\s*true/);
    const certs = read('docker/generate-certs.sh');
    expect(certs).toContain('ca.crt');
    expect(certs).toContain('AI_BROWSER_PUBLIC_HOST');
    expect(certs).toContain('must be an IPv4 address');
    expect(certs).toContain('IP.2=%s');
    expect(certs).toContain('subjectAltName=@alt_names');
    expect(certs).toContain('extendedKeyUsage=serverAuth');
    expect(certs).toContain('ca.key');
  });

  it('defaults to IME mode and provides a one-time certificate trust path', () => {
    const index = read('docker/index.html');
    expect(index).toContain('window.isSecureContext');
    expect(index).toContain('id="copy-config"');
    expect(index).toContain('id="rotate-token"');
    expect(index).toContain("'X-AI-Browser-Admin-Token': runtimeConfig.adminToken");
    expect(index).toContain('AI_BROWSER_RUNTIME_CONFIG');
    expect(read('docker/render-viewer-config.cjs')).toContain('adminToken');
    expect(read('docker/render-viewer-config.cjs')).toContain('AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE');
    expect(index).not.toContain("localStorage.getItem('aiBrowserCertificateTrusted')");
    expect(read('Dockerfile')).toContain('COPY --chown=node:node docker/render-viewer-config.cjs /app/docker/render-viewer-config.cjs');
    expect(read('Dockerfile')).toContain('COPY --chown=node:node docker/provision-viewer-admin-auth.sh /app/docker/provision-viewer-admin-auth.sh');
    const startup = read('docker/run-desktop.sh');
    expect(startup).toContain('node /app/docker/render-viewer-config.cjs');
    expect(startup.indexOf('sh /app/docker/provision-mcp-auth.sh')).toBeLessThan(
      startup.indexOf('node /app/docker/render-viewer-config.cjs'),
    );
    expect(startup.indexOf('sh /app/docker/provision-viewer-auth.sh')).toBeLessThan(
      startup.indexOf('node /app/docker/render-viewer-config.cjs'),
    );
    expect(startup).toContain('sh /app/docker/provision-viewer-admin-auth.sh');
    expect(startup.indexOf('sh /app/docker/provision-viewer-admin-auth.sh')).toBeLessThan(
      startup.indexOf('node /app/docker/render-viewer-config.cjs'),
    );
    expect(index).toContain('/ai-browser-ca.crt');
    expect(index).toContain("set('enable_ime', 'true')");
    expect(index).toContain("set('autoconnect', 'true')");
    expect(index).toContain("set('encrypt', 'true')");
    expect(index).toContain('全屏后');
    expect(index).toContain('安全上下文');
  });

  it('persists a generated Viewer password and requires HTTPS Basic Auth', () => {
    const auth = read('docker/provision-viewer-auth.sh');
    expect(auth).toContain('AI_BROWSER_VIEWER_PASSWORD_FILE');
    expect(auth).toContain('AI_BROWSER_VIEWER_PASSWORD');
    expect(auth).toContain('password_source="generated"');
    expect(auth).toContain('password_source="persistent"');
    expect(auth).toContain('Rebuild the KasmVNC hash every start');
    expect(auth).toContain('TLS_DIR=');
    expect(auth).toContain('VIEWER_PASSWORD_FILE="$TLS_DIR/viewer-password"');
    expect(auth).toContain('KASM_PASSWORD_FILE=\"$TLS_DIR/kasmvnc-passwd\"');
    expect(auth).toContain('openssl rand -hex 32');
    expect(auth).toContain('kasmvncpasswd -u ai-browser -wo');
    expect(auth).toContain('ln -s \"$KASM_PASSWORD_FILE\" \"$HOME/.kasmpasswd\"');
    expect(auth).toContain('readlink \"$HOME/.kasmpasswd\"');
    expect(auth).toContain('umask 077');
    expect(auth).toContain('chmod 0600');
    const viewerAdmin = read('docker/provision-viewer-admin-auth.sh');
    expect(viewerAdmin).toContain('viewer-admin-token');
    expect(viewerAdmin).toContain('openssl rand -hex 32');
    expect(viewerAdmin).toContain('chmod 0600');
    expect(read('docker/kasmvnc.yaml')).toContain('kasm_password_file: /data/tls/kasmvnc-passwd');
    const health = read('docker/healthcheck.cjs');
    expect(health).toContain("readFileSync('/data/tls/viewer-password'");
    expect(health).toContain('viewerAuthorization');
    expect(health).toContain('Authorization: viewerAuthorization');
  });

  it('cleans stale X11 endpoints only after confirming the display is unreachable', () => {
    const session = read('docker/run-desktop.sh');
    const probe = session.indexOf('if ! xdpyinfo -display "$DISPLAY"');
    const cleanup = session.indexOf('rm -f "$X_LOCK" "$X_SOCKET"');
    expect(session).toContain('DISPLAY_NUM="${DISPLAY##*:}"');
    expect(session).toContain('X_LOCK="/tmp/.X${DISPLAY_NUM}-lock"');
    expect(session).toContain('X_SOCKET="/tmp/.X11-unix/X${DISPLAY_NUM}"');
    expect(probe).toBeGreaterThan(-1);
    expect(cleanup).toBeGreaterThan(probe);
  });

  it('starts KasmVNC, Openbox and the existing Electron app in one process tree', () => {
    const entrypoint = read('docker/entrypoint.sh');
    expect(entrypoint).toContain('dbus-run-session -- /app/docker/run-desktop.sh');
    const session = read('docker/run-desktop.sh');
    expect(session).toContain('docker/generate-certs.sh');
    expect(session).toContain('node /app/docker/patch-kasmvnc-viewer.cjs /tmp/kasmvnc-www');
    expect(session).toContain('kasmvncserver');
    expect(session).toContain('provision-viewer-auth.sh');
    expect(session).not.toContain('-disableBasicAuth');
    expect(session).toContain('-SecurityTypes None');
    expect(session).toContain('-SecurityTypes None');
    expect(session).toContain('-noxstartup');
    expect(session).toContain('-websocketPort 6080');
    expect(session).toContain('-sslOnly 1');
    expect(session).toContain('-cert /data/tls/server.crt');
    expect(session).toContain('-key /data/tls/server.key');
    expect(session).toContain('kasmvncserver');
    expect(session).toContain('-SecurityTypes None');
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('COPY docker/kasmvnc.yaml /etc/kasmvnc/kasmvnc.yaml');
    expect(dockerfile).toContain('COPY --chown=node:node docker/patch-kasmvnc-viewer.cjs /app/docker/patch-kasmvnc-viewer.cjs');
    expect(dockerfile).toContain('COPY --chown=node:node docker/provision-viewer-auth.sh /app/docker/provision-viewer-auth.sh');
    expect(session).toContain('openbox --sm-disable');
    expect(session).toContain('node scripts/start.cjs');
    expect(session).toContain('xdotool search --onlyvisible --class');
    expect(session).toContain('xdotool windowraise');
    expect(session).toContain('xdotool windowfocus --sync');
    const health = read('docker/healthcheck.cjs');
    expect(health).toContain('port: 6080');
    expect(health).toContain('port: 9233');
    expect(health).toContain('mcpAuthorization');
    expect(health).toContain('port: 9223');
  });
});
