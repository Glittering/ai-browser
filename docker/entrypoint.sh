#!/bin/sh
set -eu

# Keep one D-Bus session for Openbox and Electron. The browser profile and the
# local CA are persisted under /data.
exec dbus-run-session -- /app/docker/run-desktop.sh
