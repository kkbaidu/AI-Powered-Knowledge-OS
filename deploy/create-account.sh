#!/usr/bin/env bash
# Creates the first account on a fresh deployment and its first organization, with that
# account as Owner. The web app has no sign-up or create-organization screen yet, so this
# goes through the API. Everyone after that is invited from the app.
#
#   deploy/create-account.sh                                  # the AtlasApp URL, looked up
#   deploy/create-account.sh https://dxxxx.cloudfront.net     # or any running Atlas
#
# The password is read without echo and is never printed or written to disk.
set -euo pipefail
BASE="${1:-}"
if [ -z "$BASE" ]; then
  BASE=$(AWS_PROFILE="${AWS_PROFILE:-atlas}" AWS_REGION="${AWS_REGION:-eu-north-1}" \
    aws cloudformation describe-stacks --stack-name AtlasApp \
    --query "Stacks[0].Outputs[?OutputKey=='Url'].OutputValue" --output text)
fi
API="${BASE%/}/api/v1"
echo "Atlas at ${BASE%/}"

read -rp "Email: " EMAIL
read -rp "Your name: " NAME
read -rsp "Password (at least 12 characters, hidden): " PASSWORD; echo
read -rp "Organization name (e.g. Acme): " ORG
# Lowercase letters, digits and single hyphens, as the API requires.
SLUG=$(printf '%s' "$ORG" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+|-+$//g')

json() { python3 -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2]))))' "$@"; }
BODY=$(mktemp)
trap 'rm -f "$BODY"' EXIT

echo "Registering $EMAIL..."
code=$(curl -s -o "$BODY" -w '%{http_code}' "$API/auth/register" -H 'content-type: application/json' \
  -d "$(json email "$EMAIL" password "$PASSWORD" displayName "$NAME")")
[ "$code" = 201 ] || { echo "Register failed ($code): $(cat "$BODY")"; exit 1; }

code=$(curl -s -o "$BODY" -w '%{http_code}' "$API/auth/login" -H 'content-type: application/json' \
  -d "$(json email "$EMAIL" password "$PASSWORD")")
unset PASSWORD
[ "$code" = 200 ] || { echo "Sign-in failed ($code): $(cat "$BODY")"; exit 1; }
TOKEN=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["data"]["accessToken"])' "$BODY")

echo "Creating organization \"$ORG\" ($SLUG)..."
code=$(curl -s -o "$BODY" -w '%{http_code}' "$API/organizations" -H 'content-type: application/json' \
  -H "authorization: Bearer $TOKEN" -d "$(json name "$ORG" slug "$SLUG")")
unset TOKEN
[ "$code" = 201 ] || { echo "Organization failed ($code): $(cat "$BODY")"; exit 1; }
echo "Done. Sign in at ${BASE%/}"
