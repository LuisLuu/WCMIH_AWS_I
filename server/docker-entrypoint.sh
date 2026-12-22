#!/bin/sh
set -eu

HASH_FILE="/app/node_modules/.deps-hash"

compute_deps_hash() {
  if [ -f /app/package-lock.json ]; then
    cat /app/package.json /app/package-lock.json | sha256sum | awk '{print $1}'
  else
    cat /app/package.json | sha256sum | awk '{print $1}'
  fi
}

CURRENT_HASH="$(compute_deps_hash)"
STORED_HASH=""
if [ -f "$HASH_FILE" ]; then
  STORED_HASH="$(cat "$HASH_FILE")"
fi

NEEDS_INSTALL=0
if [ "$CURRENT_HASH" != "$STORED_HASH" ]; then
  NEEDS_INSTALL=1
elif [ ! -d /app/node_modules/express ] \
  || [ ! -d /app/node_modules/pg ] \
  || [ ! -d /app/node_modules/dotenv ] \
  || [ ! -d /app/node_modules/zod ]; then
  NEEDS_INSTALL=1
fi

if [ "$NEEDS_INSTALL" -eq 1 ]; then
  echo "[api-entrypoint] Syncing /app/node_modules with package manifest..."
  cd /app
  if [ -f /app/package-lock.json ]; then
    npm ci
  else
    npm install
  fi
  printf '%s\n' "$CURRENT_HASH" > "$HASH_FILE"
fi

exec "$@"
