#!/usr/bin/env bash
# Local CI: type-check and run the test suite against a real PostgreSQL.
# Uses DATABASE_URL when it is set; otherwise starts the Docker database from
# docker-compose.yml and uses a throwaway database named pcon_test in it.
# The tests wipe the `public` schema of whatever database they are pointed at.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${DATABASE_URL:-}" ]; then
  echo "==> Starting PostgreSQL (docker compose)"
  docker compose up -d --wait db
  docker compose exec -T db psql -U pcon -d pcon -tAc "select 1 from pg_database where datname = 'pcon_test'" | grep -q 1 \
    || docker compose exec -T db createdb -U pcon pcon_test
  export DATABASE_URL="postgres://pcon:pcon@localhost:5432/pcon_test"
fi

case "$DATABASE_URL" in
  *test*) ;;
  *) echo "Refusing to run: the database name in DATABASE_URL must contain 'test', because the tests wipe it." >&2; exit 1 ;;
esac

[ -d node_modules ] || npm ci
echo "==> Type check"
npm run typecheck
echo "==> Tests"
npm test
echo "==> CI passed"
