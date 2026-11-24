#!/bin/sh
# Container entry. Arguments replace the default command, e.g.
#   docker compose run --rm agent dsh --profile circle --dump-config
#   docker compose exec agent bash
set -eu

mkdir -p "$HOME" "$DSH_HOME/profiles" "$DSH_AGENTS_HOME" "$(dirname "$CIRCLE_SETTINGS_FILE")"

# The circle profile comes from the image. Link it into the data volume so the runtime finds
# it under $DSH_HOME/profiles; anything else in $DSH_HOME (sessions, storages) is user data.
PROFILE="$DSH_HOME/profiles/circle"
if [ -e "$PROFILE" ] && [ ! -L "$PROFILE" ]; then
  mv "$PROFILE" "$PROFILE.replaced-$(date +%s)"
fi
ln -sfn "$CIRCLE_HOME/dsh-home/profiles/circle" "$PROFILE"

if [ "$#" -gt 0 ]; then
  exec "$@"
fi
exec node "$CIRCLE_HOME/host/dist/bin.js"
