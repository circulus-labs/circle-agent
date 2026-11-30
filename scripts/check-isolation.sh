#!/bin/sh
# Checks, in a running agent container, that the model's tools (user "node") can neither read nor
# replace what belongs to "circle" and root. Harmless: it only tests permissions, and tries renames
# and writes that must fail. Usage: scripts/check-isolation.sh <container>
set -eu
C="${1:?usage: check-isolation.sh <container>}"
docker exec -i -u node "$C" sh -s <<'IN'
fail=0
bad() { echo "FAIL  $1"; fail=1; }
ok() { echo "ok    $1"; }
[ "$(id -un)" = node ] || { echo "not running as node"; exit 2; }

for f in /opt/circle /opt/circle/entrypoint.sh /opt/circle/browserd /opt/circle/home /opt/circle/host /data /keys; do
  [ -e "$f" ] || { [ "$f" = /keys ] && continue; bad "$f is missing"; continue; }
  if [ -w "$f" ]; then bad "node can write $f"; else ok "not writable: $f"; fi
done
n=$(find /opt/circle -path /opt/circle/dsh-home -prune -o ! -type l \( -user node -o -writable \) -print 2>/dev/null | wc -l)
if [ "$n" -eq 0 ]; then ok "nothing under /opt/circle is node's"; else bad "$n files under /opt/circle are node's"; fi

for d in /data/circle-browser /data/circle-home; do
  if mv -T "$d" "$d.moved" 2>/dev/null; then mv -T "$d.moved" "$d"; bad "node can rename $d"; else ok "cannot rename $d"; fi
  if ls "$d" >/dev/null 2>&1; then bad "node can list $d"; else ok "cannot read $d"; fi
done
if [ -d /keys ] && ls /keys >/dev/null 2>&1; then bad "node can list /keys"; else ok "cannot read /keys"; fi
for s in /run/circle/browser-admin.sock /run/circle/relay-token; do
  if [ -r "$s" ] || [ -w "$s" ]; then bad "node can open $s"; else ok "cannot open $s"; fi
done
for p in /proc/[0-9]*; do
  [ "$(stat -c %U "$p" 2>/dev/null)" = circle ] || continue
  if cat "$p/environ" >/dev/null 2>&1 || ls "$p/fd" >/dev/null 2>&1; then bad "node can inspect circle's process ${p#/proc/}"; fi
done
[ "$fail" -eq 0 ] && echo "isolation holds" || echo "ISOLATION BROKEN"
exit "$fail"
IN
