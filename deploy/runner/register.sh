#!/usr/bin/env bash
# Registers the runner. Run on the server, with a fresh token from GitHub (Settings, Actions, Runners) on standard input.
# The token is used once and not stored; the runner's own credentials stay in the "state" volume.
set -euo pipefail
cd "$(dirname "$0")"
read -rs TOKEN; export TOKEN
docker compose run --rm -T --no-deps --user root --cap-add CHOWN --entrypoint chown runner 1001:1001 /state </dev/null
docker compose run --rm -T --no-deps -e TOKEN --entrypoint bash runner -c '
  ./config.sh --unattended --replace --url https://github.com/evcloud-ma/ocpp-proxy --token "$TOKEN" --name citrineos --labels citrineos --work _work &&
  cp -a .runner .credentials .credentials_rsaparams /state/' </dev/null
docker compose up -d
