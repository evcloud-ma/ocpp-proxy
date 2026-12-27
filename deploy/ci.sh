#!/usr/bin/env bash
# The steps of .github/workflows/deploy.yml. They run in the runner container (deploy/runner) and use the server's Docker.
# The server has 1 GB of memory, so everything happens one after the other and with limits.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="${DEPLOY_DIR:-/home/ubuntu/ocpp}"
case "${1:-}" in
  build)
    docker build --provenance=false --target source -t ocpp-proxy:ci-test .
    docker build --provenance=false -t ocpp-proxy:ci .
    ;;
  test)
    docker rm -fv ocpp-ci-db >/dev/null 2>&1 || true
    docker network create ocpp-ci >/dev/null 2>&1 || true
    docker run -d --name ocpp-ci-db --network ocpp-ci --memory 200m -e POSTGRES_PASSWORD=test --tmpfs /var/lib/postgresql/data postgres:17-alpine \
      -c fsync=off -c max_connections=100 -c shared_buffers=32MB >/dev/null
    for _ in $(seq 60); do docker exec ocpp-ci-db pg_isready -q -h 127.0.0.1 && break; sleep 1; done
    docker run --rm --network ocpp-ci --memory 400m -e TEST_DATABASE_URL=postgres://postgres:test@ocpp-ci-db:5432/postgres ocpp-proxy:ci-test \
      node --test --test-force-exit --test-concurrency=1 --test-reporter=spec 'test/*.test.ts'
    ;;
  deploy)
    cp compose.yml .env.example "$DIR/"
    cd "$DIR"
    # Without a good dump there is no way back, so the deploy stops here. In an "a && b" line, set -e would not notice.
    if ! docker compose exec -T db pg_dump -Fc -U ocpp ocpp > backups/before-deploy.dump.tmp || [ ! -s backups/before-deploy.dump.tmp ]; then
      rm -f backups/before-deploy.dump.tmp
      echo 'The database could not be dumped. Nothing was deployed.'
      exit 1
    fi
    mv backups/before-deploy.dump.tmp backups/before-deploy.dump
    docker tag ocpp-proxy:latest ocpp-proxy:previous
    docker tag ocpp-proxy:ci ocpp-proxy:latest
    if ! docker compose up -d --wait --wait-timeout 180; then
      docker compose logs --tail 40 app
      echo 'The new version did not start. Going back to the previous one.'
      docker tag ocpp-proxy:previous ocpp-proxy:latest
      docker compose up -d --wait --wait-timeout 180
      exit 1
    fi
    docker compose ps
    ;;
  clean)
    docker rm -fv ocpp-ci-db >/dev/null 2>&1 || true
    docker network rm ocpp-ci >/dev/null 2>&1 || true
    docker image rm ocpp-proxy:ci-test ocpp-proxy:ci >/dev/null 2>&1 || true
    docker image prune -f >/dev/null
    docker builder prune -f --keep-storage 2GB >/dev/null 2>&1 || true
    ;;
  *) echo "Usage: $0 build|test|deploy|clean" >&2; exit 2 ;;
esac
