#!/usr/bin/env bash
# Checks a running production stack from outside, through its one entry point, the way a
# person would reach it. CI runs it after starting compose.production.yml; it works locally:
#   deploy/smoke.sh http://localhost:8080
# Against production, pass --read-only: it then writes nothing (no account is registered),
# so every deploy leaves the database as it found it (ADR-032).
#   deploy/smoke.sh https://<distribution>.cloudfront.net --read-only
set -euo pipefail
BASE="${1:-http://localhost:8080}"
READ_ONLY="${2:-}"
API="$BASE/api/v1"
EMAIL="smoke-$(date +%s)-$RANDOM@example.com"
PASSWORD="smoke test password $RANDOM"

fail() { echo "FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# The page, served by the standalone Next.js server through Caddy.
[ "$(status "$BASE/")" = 200 ] || fail "web app did not answer"

# The API through both proxies, with Postgres and Redis reachable.
[ "$(status "$API/health/ready")" = 200 ] || fail "API not ready"

if [ "$READ_ONLY" = "--read-only" ]; then
  # Signing in as nobody goes through validation, the rate limiter (Redis) and a user lookup
  # (Postgres), and is refused without writing anything. A 500 here means a broken schema.
  BODY="{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
  code=$(status "$API/auth/login" -H 'content-type: application/json' -d "$BODY")
  [ "$code" = 401 ] || fail "login as an unknown account answered $code, expected 401"
  echo "Smoke test (read-only) passed against $BASE"
  exit 0
fi

# The release step ran: registering needs the schema and the seeded permissions.
BODY="{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
code=$(status "$API/auth/register" -H 'content-type: application/json' -d "$BODY")
[ "$code" = 201 ] || fail "register answered $code"

# Signing in sets the refresh cookie, marked Secure because NODE_ENV is production.
headers=$(curl -s -D - -o /dev/null "$API/auth/login" -H 'content-type: application/json' -d "$BODY")
grep -qi '^set-cookie: refresh_token=.*; Secure' <<<"$headers" || fail "login cookie missing or not Secure"

echo "Smoke test passed against $BASE"
