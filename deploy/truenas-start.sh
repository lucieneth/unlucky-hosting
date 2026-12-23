#!/bin/sh
# Starts the last confirmed version of Unlucky Hosting. The compose file runs this in the container.
#
# Versions live in /data/releases/<commit>. The file /data/current-release says which one runs:
# the first line is the current version, the second one the version before it. The Update button
# changes it. A restart of the container never brings a new version by itself.
set -eu

export APP_DIR="${APP_DIR:-/app}"
export DATA_DIR="${DATA_DIR:-/data}"
releases="$DATA_DIR/releases"
pointer="$DATA_DIR/current-release"

is_built() {
  [ -n "$1" ] && [ -f "$releases/$1/dist/supervisor/main.js" ]
}

run() {
  echo "Starting version $(echo "$1" | cut -c1-7)."
  exec node "$releases/$1/dist/supervisor/main.js"
}

current=''
previous=''
if [ -f "$pointer" ]; then
  current="$(sed -n 1p "$pointer")"
  previous="$(sed -n 2p "$pointer")"
fi

if is_built "$current"; then
  run "$current"
fi

# The first start, or somebody deleted the built versions.
wanted="${current:-$(git -C "$APP_DIR" rev-parse HEAD)}"
echo "Building version $(echo "$wanted" | cut -c1-7). This takes a few minutes."
if node "$APP_DIR/src/server/build-release.ts" "$wanted"; then
  printf '%s\n%s\n' "$wanted" "$previous" > "$pointer.tmp"
  mv "$pointer.tmp" "$pointer"
  run "$wanted"
fi

for version in "$previous" $(ls -t "$releases" 2>/dev/null); do
  if is_built "$version"; then
    echo "Going back to the last version that works."
    run "$version"
  fi
done

echo "There is no version that could run. The messages above say why the build failed." >&2
exit 1
