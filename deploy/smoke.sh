#!/usr/bin/env bash
# Checks a running production stack from outside, through its one entry point, the way a
# person would reach it. CI runs it after starting compose.production.yml; it works locally:
#   deploy/smoke.sh http://localhost:8080
set -euo pipefail
BASE="${1:-http://localhost:8080}"
API="$BASE/api/v1"
EMAIL="smoke-$(date +%s)-$RANDOM@example.com"
PASSWORD="smoke test password $RANDOM"

fail() { echo "FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# The page, served by the standalone Next.js server through Caddy.
[ "$(status "$BASE/")" = 200 ] || fail "web app did not answer"

# The API through both proxies, with Postgres and Redis reachable.
[ "$(status "$API/health/ready")" = 200 ] || fail "API not ready"

# The release step ran: registering needs the schema and the seeded permissions.
BODY="{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
code=$(status "$API/auth/register" -H 'content-type: application/json' -d "$BODY")
[ "$code" = 201 ] || fail "register answered $code"

# Signing in sets the refresh cookie, marked Secure because NODE_ENV is production.
headers=$(curl -s -D - -o /dev/null "$API/auth/login" -H 'content-type: application/json' -d "$BODY")
grep -qi '^set-cookie: refresh_token=.*; Secure' <<<"$headers" || fail "login cookie missing or not Secure"

echo "Smoke test passed against $BASE"
