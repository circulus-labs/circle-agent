#!/bin/sh
# Starts dsh Web with the DS Bot plugin. Any arguments replace the default command,
# e.g. `docker compose run --rm dsh dsh headless "say hi"` or `... bash`.
set -eu

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

PROFILE_DIR="$DSH_HOME/profiles/web"
PORT="${DSH_PORT:-8800}"
PUBLIC_URL="${DSH_PUBLIC_URL:-http://localhost:${PORT}/}"
BIND="$(hostname -i | awk '{print $1}')"

# A virtual screen for the Bots' browser, and a way to look at it. DS Bot runs the
# browser headed whenever DISPLAY is set, so this is what switches it out of headless.
# SCREEN=off skips all of it; the image carries no headless browser, so the Bots'
# browser tools then fail to start (drop --no-shell in the Dockerfile to get one).
if [ "${SCREEN:-on}" != "off" ]; then
  export DISPLAY=:99
  rm -f /tmp/.X99-lock
  Xvfb "$DISPLAY" -screen 0 "${SCREEN_SIZE:-1440x1000x24}" -nolisten tcp >/tmp/xvfb.log 2>&1 &
  i=0
  while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 50 ]; do i=$((i + 1)); sleep 0.1; done
  openbox >/tmp/openbox.log 2>&1 &
  # VNC stays on the container's loopback; only the noVNC web page is reachable from
  # outside, and compose publishes that to the host's loopback only.
  if [ -n "${VNC_PASSWORD:-}" ]; then
    x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass >/dev/null 2>&1
    set -- -rfbauth /tmp/vncpass
  else
    set -- -nopw
  fi
  x11vnc -display "$DISPLAY" -localhost -rfbport 5900 -forever -shared -quiet "$@" >/tmp/x11vnc.log 2>&1 &
  set --
  websockify --web /usr/share/novnc "${BIND}:${VNC_WEB_PORT:-6080}" localhost:5900 >/tmp/novnc.log 2>&1 &
  echo "entrypoint: screen on $DISPLAY, view it at http://localhost:${VNC_WEB_PORT:-6080}/vnc.html?autoconnect=1&resize=scale"
fi

# First start on an empty volume: create the web profile and add DS Bot to it.
# `dsh plugin` forwards to pnpm in the profile folder and adds the bundle row.
if [ ! -d "$PROFILE_DIR/node_modules/ds-bot" ]; then
  echo "entrypoint: installing ds-bot@${DS_BOT_VERSION} into the web profile"
  dsh plugin --profile web add "ds-bot@${DS_BOT_VERSION}"
fi

# Turn on DS Bot's browser tools once: add a `bot` row to the profile's patch layer if
# it has none. After that the row is yours: edit or delete it in the file directly
# (to keep it off, leave a `- id: bot` row without browserPlugin).
PATCH="$PROFILE_DIR/cordis.patch.yml"
if [ -n "${DS_BOT_BROWSER_PLUGIN:-}" ] && [ -f "$PATCH" ] && ! grep -q '^- id: bot$' "$PATCH"; then
  echo "entrypoint: enabling the ds-bot browser plugin \"${DS_BOT_BROWSER_PLUGIN}\""
  sed -i '/^\[\]$/d' "$PATCH"
  cat >> "$PATCH" <<EOF
- id: bot
  name: ds-bot
  config:
    browserPlugin: ${DS_BOT_BROWSER_PLUGIN}   # refs | script | task
EOF
fi

# dsh refuses 0.0.0.0, so bind the container's own address. The browser reaches it
# through the published port under another name, which the trust fence must be told.
set -- web --no-open --host "$BIND" --port "$PORT" --public-url "$PUBLIC_URL"
for authority in ${DSH_TRUSTED_HOSTS:-localhost:${PORT} 127.0.0.1:${PORT}}; do
  set -- "$@" --trusted-host "$authority"
done

echo "entrypoint: dsh $*"
exec dsh "$@"
