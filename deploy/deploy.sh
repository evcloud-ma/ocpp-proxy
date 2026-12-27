#!/usr/bin/env bash
# Builds the image here (the server is too small to build on) and deploys it over SSH.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST="${1:-citrineos}"; DIR=/home/ubuntu/ocpp
docker build --platform linux/amd64 -t ocpp-proxy:latest .
docker save ocpp-proxy:latest | gzip -1 | ssh "$HOST" 'gunzip | docker load'
scp -q compose.yml .env.example "$HOST:$DIR/"
ssh "$HOST" "cd $DIR && umask 077 && mkdir -p data backups && if [ ! -f .env ]; then
  sed -e \"s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=\$(openssl rand -hex 24)/\" -e \"s/^APP_SECRET=.*/APP_SECRET=\$(openssl rand -hex 32)/\" .env.example > .env; echo 'Created .env with new secrets'; fi
docker compose up -d --wait --wait-timeout 120 && docker image prune -f >/dev/null && docker compose ps"
