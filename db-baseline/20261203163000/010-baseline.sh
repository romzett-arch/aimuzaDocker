#!/bin/sh

# The PostgreSQL entrypoint invokes this only while initializing an empty PGDATA.
(
  set -eu
  incomplete="$PGDATA/.baseline-incomplete"
  : > "$incomplete"
  if [ "$POSTGRES_USER" != aimuza ]; then
    echo "This schema baseline requires POSTGRES_USER=aimuza" >&2
    exit 1
  fi

  cd /docker-entrypoint-initdb.d/snapshot
  sha256sum -c SHA256SUMS

  # initdb has already created the owner with its configured password.
  # The snapshot contains role attributes and memberships, without passwords.
  sed '/^CREATE ROLE aimuza;[[:space:]]*$/d' roles.sql |
    psql -X -v ON_ERROR_STOP=1 --single-transaction --no-password \
      --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f - -f schema.sql
  rm "$incomplete"
  echo "AIMUZA PostgreSQL baseline 20261203163000 restored"
)
