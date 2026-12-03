#!/bin/sh
set -e

if [ "$(id -u)" = "0" ]; then
  mkdir -p /app/data/db /app/data/db-backups
  chown node:node /app/data
  chown -R node:node /app/data/db /app/data/db-backups
  exec gosu node "$@"
fi

exec "$@"
