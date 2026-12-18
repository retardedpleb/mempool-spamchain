#!/bin/sh
# Always build the current working tree before replacing the running app.
set -eu
cd "$(dirname "$0")"

if ! docker compose version >/dev/null 2>&1; then
  echo 'The Docker Compose plugin is required (docker compose).' >&2
  exit 1
fi

docker compose config --quiet
echo 'Building spamchain/local:latest from the local frontend and backend...'
# api and web share this image; build it only once. A failed build stops here.
docker compose build api
# Create bind mounts as the invoking user, not as root via the Docker daemon.
mkdir -p data-knots mysql/knots
# Stop clients before Compose switches MariaDB to the Knots data directory.
docker compose stop web api
docker compose up -d --no-build db api
# Recreate web after api so nginx resolves the new API container address.
docker compose up -d --no-build --no-deps --force-recreate web
docker compose ps
echo 'Local Spamchain started: http://localhost (refresh the browser with Ctrl+Shift+R).'
