#!/bin/sh
# Prepares the folders and gives up the rights of root before anything else runs.
set -eu

fail() {
  echo "$1" >&2
  exit 1
}

if [ "$(id -u)" = 0 ]; then
  for id in "$PUID" "$PGID"; do
    case "$id" in
      '' | *[!0-9]* | 0*) fail "PUID and PGID have to be numbers above 0, for example 1000." ;;
    esac
  done
  for dir in /data /servers /backups; do
    # Docker creates missing folders as root. Folders that belong to somebody else stay as they are.
    if [ "$(stat -c %u "$dir")" = 0 ]; then
      chown "$PUID:$PGID" "$dir" || true
    fi
  done
  export HOME=/data/home
  exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups --no-new-privs "$0" "$@"
fi

for dir in /data /servers; do
  [ -w "$dir" ] || fail "The folder mounted at $dir cannot be written to by user $(id -u). Give it to that user, or set PUID and PGID to its owner."
done
[ -w /backups ] || echo "The folder mounted at /backups cannot be written to by user $(id -u), so backups will fail." >&2

export HOME=/data/home
mkdir -p "$HOME"
exec "$@"
