#!/bin/sh
# Container entry. Arguments replace the default command (they run as "node"), e.g.
#   docker compose run --rm agent dsh --profile circle --dump-config
#   docker compose exec -u node agent bash
#
# Started as root (the image default), it splits the container between two system users:
#   node    agent-host, dsh and every tool the model calls
#   circle  browserd (the browser and the user's site credentials) and, in plan B, the home server
#           (identity key, paired devices, conversation database): files "node" cannot read
# Root needs CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETUID and SETGID for this (see the compose files); the
# processes it starts drop to their user and lose them. Started as "node" (--user node), everything
# runs as node, as before, without browserd.
set -eu

ROOT=0
[ "$(id -u)" = 0 ] && ROOT=1
if [ "$ROOT" = 1 ] && ! setpriv --reuid=node --regid=node --init-groups -- true 2>/dev/null; then
  echo "entrypoint: started as root but cannot switch users; add cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETUID, SETGID] (see compose.yaml), or run with --user node" >&2
  exit 1
fi
as_node() {
  if [ "$ROOT" = 1 ]; then setpriv --reuid=node --regid=node --init-groups -- "$@"; else "$@"; fi
}

# The top of the data volume is root's. Whoever owns a directory can rename what is in it: if node
# owned /data, the model's tools could move circle's directories away and put their own in place
# for the next start. Nothing of node's is running yet, so nothing can race these checks.
if [ "$ROOT" = 1 ]; then
  chown -h root:root /data
  chmod 755 /data
  for dir in "$HOME" "$DSH_HOME" "$DSH_AGENTS_HOME" "$(dirname "$CIRCLE_SETTINGS_FILE")"; do
    if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then install -d -o node -g node -m 755 "$dir"; fi
  done
fi

# node's part of the data volume. The circle profile comes from the image: link it in, so the
# runtime finds it under $DSH_HOME/profiles; anything else in $DSH_HOME is user data.
as_node sh -c '
  mkdir -p "$HOME" "$DSH_HOME/profiles" "$DSH_AGENTS_HOME" "$(dirname "$CIRCLE_SETTINGS_FILE")"
  PROFILE="$DSH_HOME/profiles/circle"
  if [ -e "$PROFILE" ] && [ ! -L "$PROFILE" ]; then mv "$PROFILE" "$PROFILE.replaced-$(date +%s)"; fi
  ln -sfn "$CIRCLE_HOME/dsh-home/profiles/circle" "$PROFILE"
'

if [ "$#" -gt 0 ]; then
  if [ "$ROOT" = 1 ]; then exec setpriv --reuid=node --regid=node --init-groups -- "$@"; fi
  exec "$@"
fi

# circle's part: owner-only directories, and /run/circle for the sockets. A directory that is a
# link or belongs to anyone but circle (or root) was not made here: it is set aside, never adopted.
claim_dir() {
  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -d "$1" ]; } ||
     { [ -d "$1" ] && case "$(stat -c %U "$1")" in circle|root) false ;; *) true ;; esac; }; then
    echo "entrypoint: $1 was not made by this container; moved to $1.untrusted" >&2
    mv -T "$1" "$1.untrusted-$(date +%s)"
  fi
  install -d -o circle -g circle -m 700 "$1"
  chown -hR circle:circle "$1"
}
if [ "$ROOT" = 1 ]; then
  install -d -o circle -g circle -m 755 /run/circle
  claim_dir "$CIRCLE_BROWSER_DIR"
  claim_dir /data/circle-home
  # The key that seals the stored logins: on its own volume, so a copy of /data alone opens nothing.
  if mountpoint -q /keys; then
    chown -h circle:circle /keys
    chmod 700 /keys
    CIRCLE_SECRETS_KEY_FILE=/keys/secrets.key
  else
    echo "entrypoint: no volume at /keys: the key for stored logins is kept next to them in $CIRCLE_BROWSER_DIR" >&2
    CIRCLE_SECRETS_KEY_FILE="$CIRCLE_BROWSER_DIR/secrets.key"
  fi
else
  unset CIRCLE_BROWSER_SOCKET CIRCLE_BROWSER_ADMIN_SOCKET
fi

PIDS=""
start_node() {
  as_node "$@" &
  PIDS="$PIDS $!"
}
start_circle() {
  setpriv --reuid=circle --regid=circle --init-groups -- "$@" &
  PIDS="$PIDS $!"
}

# browserd: Chromium runs as circle, with its own home for Chromium's state.
if [ "$ROOT" = 1 ]; then
  start_circle env HOME="$CIRCLE_BROWSER_DIR" CIRCLE_SECRETS_KEY_FILE="$CIRCLE_SECRETS_KEY_FILE" node "$CIRCLE_HOME/browserd/bin.js"
fi

# Plan B (circle-docs/e2e-relay.md): with CIRCLE_RELAY_URL set, the agent's home server (the Circle
# gateway in home mode, loopback only) runs next to agent-host. Devices reach it only through the
# relay, end-to-end encrypted. agent-host and the plugins talk to it like to any gateway.
if [ -n "${CIRCLE_RELAY_URL:-}" ]; then
  export GATEWAY_DATA_DIR="${GATEWAY_DATA_DIR:-/data/circle-home}"
  export GATEWAY_CLIENT_HOST=127.0.0.1 GATEWAY_CLIENT_PORT="${GATEWAY_CLIENT_PORT:-8080}"
  export GATEWAY_AGENT_HOST=127.0.0.1 GATEWAY_AGENT_PORT="${GATEWAY_AGENT_PORT:-8081}"
  export GATEWAY_AGENT_TOKEN_FILE="$GATEWAY_DATA_DIR/agent-token"
  export CIRCLE_GATEWAY_URL="ws://127.0.0.1:$GATEWAY_AGENT_PORT/v1/agent"
  unset CIRCLE_AGENT_TOKEN
  RELAY_TOKEN_FILE="${CIRCLE_RELAY_TOKEN_FILE:-}"
  unset CIRCLE_RELAY_TOKEN_FILE

  if [ "$ROOT" = 1 ]; then
    # The home server's agent credential, made here so agent-host and the plugins (as node) get a
    # copy of it without being able to read the home server's directory.
    if [ ! -s "$GATEWAY_AGENT_TOKEN_FILE" ]; then
      node -e "process.stdout.write('cat_' + require('node:crypto').randomBytes(32).toString('base64url') + '\n')" > "$GATEWAY_AGENT_TOKEN_FILE"
    fi
    chown circle:circle "$GATEWAY_AGENT_TOKEN_FILE"
    chmod 600 "$GATEWAY_AGENT_TOKEN_FILE"
    install -o node -g node -m 600 "$GATEWAY_AGENT_TOKEN_FILE" /run/circle/agent-token
    export CIRCLE_AGENT_TOKEN_FILE=/run/circle/agent-token
    # The relay credential arrives on a shared volume when the relay first starts: copy it for circle.
    HOME_RELAY_TOKEN=""
    if [ -n "$RELAY_TOKEN_FILE" ]; then
      i=0
      while [ ! -s "$RELAY_TOKEN_FILE" ] && [ "$i" -lt 240 ]; do sleep 0.5; i=$((i + 1)); done
      install -o circle -g circle -m 600 "$RELAY_TOKEN_FILE" /run/circle/relay-token
      HOME_RELAY_TOKEN=/run/circle/relay-token
    fi
    start_circle env HOME="$GATEWAY_DATA_DIR" CIRCLE_RELAY_TOKEN_FILE="$HOME_RELAY_TOKEN" node "$CIRCLE_HOME/home/dist/bin.js"
  else
    mkdir -p "$GATEWAY_DATA_DIR"
    export CIRCLE_AGENT_TOKEN_FILE="$GATEWAY_AGENT_TOKEN_FILE"
    env CIRCLE_RELAY_TOKEN_FILE="$RELAY_TOKEN_FILE" node "$CIRCLE_HOME/home/dist/bin.js" &
    PIDS="$PIDS $!"
  fi
  # agent-host reads its credential once at start.
  i=0
  while [ ! -s "$CIRCLE_AGENT_TOKEN_FILE" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
fi

# Not the admin socket: that one is for the home server only.
start_node env -u CIRCLE_BROWSER_ADMIN_SOCKET node "$CIRCLE_HOME/host/dist/bin.js"

stopping=0
# shellcheck disable=SC2086
trap 'stopping=1; kill -TERM $PIDS 2>/dev/null || true' TERM INT
# Any one of them ending ends the container, so the restart policy brings them all back.
alive() {
  for pid in $PIDS; do kill -0 "$pid" 2>/dev/null || return 1; done
}
while alive; do sleep 1; done
# shellcheck disable=SC2086
kill -TERM $PIDS 2>/dev/null || true
wait || true
[ "$stopping" = 1 ] && exit 0
exit 1
