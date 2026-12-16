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

# The release step ran: registering needs the schema and the seeded permissions. It also
# writes the confirmation email to the outbox in the same transaction (ADR-036, ADR-038).
BODY="{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
response=$(curl -s -w '\n%{http_code}' "$API/auth/register" -H 'content-type: application/json' -d "$BODY")
[ "$(tail -n1 <<<"$response")" = 201 ] || fail "register answered $(tail -n1 <<<"$response")"
grep -q '"verificationRequired":true' <<<"$response" || fail "register did not ask for the email to be confirmed"

# Until the address is confirmed, the right password is still refused.
code=$(curl -s -o /dev/null -w '%{http_code}' "$API/auth/login" -H 'content-type: application/json' -d "$BODY")
[ "$code" = 403 ] || fail "login before confirming the email answered $code, expected 403"

# The refresh cookie is marked Secure because NODE_ENV is production. Signing out clears it
# with the same attributes, which shows them without needing a confirmed account.
headers=$(curl -s -D - -o /dev/null -X POST "$API/auth/logout")
grep -qi '^set-cookie: refresh_token=.*; Secure' <<<"$headers" || fail "refresh cookie not marked Secure"

echo "Smoke test passed against $BASE"
