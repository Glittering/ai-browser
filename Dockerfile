# Run the existing Electron AI Browser in one Linux container and expose its
# real desktop through KasmVNC's browser-native remote desktop client.
FROM node:22-bookworm-slim


ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:1 \
    SCREEN_WIDTH=1600 \
    SCREEN_HEIGHT=1000 \
    LANG=C.UTF-8 \
    AI_BROWSER_GPU=off \
    AI_BROWSER_USER_DATA=/data/user-data \
    AI_BROWSER_DOWNLOAD_DIR=/data/downloads \
    AI_BROWSER_PORT=9223

# Pin KasmVNC and verify the architecture-specific upstream release artifact.
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) \
        KASM_ARCH=amd64; \
        KASM_SHA256=5f4bfda43e89178782eac37ae463b1d95d16ac5e45da8b7989ec75404e764993 \
        ;; \
      arm64) \
        KASM_ARCH=arm64; \
        KASM_SHA256=b847429cbcf95736fdd5c3be682eea38cae4d689f012eec9c2d5f221b175d1c2 \
        ;; \
      *) echo "Unsupported Debian architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      dbus-x11 \
      fonts-liberation \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libatspi2.0-0 \
      libcups2 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0 \
      libgtk-3-0 \
      libnotify4 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libpangocairo-1.0-0 \
      libx11-6 \
      libx11-xcb1 \
      libxcb1 \
      libxcomposite1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
      libxrender1 \
      libxshmfence1 \
      libxss1 \
      libxtst6 \
      libvulkan1 \
      openssl \
      openbox \
      tini \
      x11-utils \
      xauth; \
    curl -fsSL \
      "https://github.com/kasmtech/KasmVNC/releases/download/v1.5.2/kasmvncserver_debian_bookworm_1.5.2_${KASM_ARCH}.deb" \
      -o /tmp/kasmvncserver.deb; \
    echo "$KASM_SHA256  /tmp/kasmvncserver.deb" | sha256sum -c -; \
    apt-get install -y --no-install-recommends /tmp/kasmvncserver.deb; \
    rm -f /tmp/kasmvncserver.deb; \
    rm -rf /var/lib/apt/lists/*

RUN apt-get update && apt-get install -y --no-install-recommends xdotool \
    && rm -rf /var/lib/apt/lists/*

# Prepare writable runtime directories before dropping privileges. Dependencies
# and application files are then created/copied as node, avoiding a recursive
# ownership rewrite over the large Electron node_modules tree.
RUN install -d -o node -g node /app /data /data/user-data /data/downloads /data/tls /home/node/.vnc

USER node
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev \
    && node node_modules/electron/install.js

COPY --chown=node:node . .
COPY docker/kasmvnc.yaml /etc/kasmvnc/kasmvnc.yaml
COPY --chown=node:node docker/entrypoint.sh /app/docker/entrypoint.sh
COPY --chown=node:node docker/run-desktop.sh /app/docker/run-desktop.sh
COPY --chown=node:node docker/generate-certs.sh /app/docker/generate-certs.sh
COPY --chown=node:node docker/provision-viewer-auth.sh /app/docker/provision-viewer-auth.sh
COPY --chown=node:node docker/provision-mcp-auth.sh /app/docker/provision-mcp-auth.sh
COPY --chown=node:node docker/provision-viewer-admin-auth.sh /app/docker/provision-viewer-admin-auth.sh
COPY --chown=node:node docker/index.html /app/docker/index.html
COPY --chown=node:node docker/render-viewer-config.cjs /app/docker/render-viewer-config.cjs
COPY --chown=node:node docker/healthcheck.cjs /app/docker/healthcheck.cjs
COPY --chown=node:node docker/patch-kasmvnc-viewer.cjs /app/docker/patch-kasmvnc-viewer.cjs

# Electron's Chromium sandbox is the only app file that must remain root-owned
# and setuid. Apply that one-file permission change without chowning /app.
USER root
RUN chmod 0755 /app/docker/entrypoint.sh /app/docker/run-desktop.sh /app/docker/generate-certs.sh /app/docker/provision-viewer-auth.sh /app/docker/provision-mcp-auth.sh /app/docker/provision-viewer-admin-auth.sh \
    && chown root:root /app/node_modules/electron/dist/chrome-sandbox \
    && chmod 4755 /app/node_modules/electron/dist/chrome-sandbox

USER node
VOLUME ["/data"]
EXPOSE 6080 9233

# Tini is the sole init process; Compose must not add a second init wrapper.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/docker/entrypoint.sh"]
