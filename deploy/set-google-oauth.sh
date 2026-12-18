#!/usr/bin/env bash
# Stores what Google sign-in and the Drive and Calendar connectors need in AWS Secrets Manager (ADR-045):
#   atlas/google-oauth          {"clientId", "clientSecret"} of the Google OAuth client
#   atlas/connector-secret-key  32 random bytes, base64, that seal their refresh tokens
#
#   deploy/set-google-oauth.sh
#
# The client secret is read without echo. Neither it nor the connector key is ever printed,
# logged or written to disk. The connector key is made once and never replaced: a new key
# couldn't open the tokens already stored, and every Drive folder and Calendar would need
# connecting again.
set -euo pipefail
export AWS_PROFILE="${AWS_PROFILE:-atlas}" AWS_REGION="${AWS_REGION:-eu-north-1}"
OAUTH=atlas/google-oauth
KEY_SECRET=atlas/connector-secret-key

read -rp "Google OAuth client ID: " CLIENT_ID
CLIENT_ID=$(printf '%s' "$CLIENT_ID" | LC_ALL=C tr -d '[:space:][:cntrl:]')
case "$CLIENT_ID" in
  *.apps.googleusercontent.com) ;;
  *) echo "That isn't an OAuth client ID (it ends in .apps.googleusercontent.com). Nothing was stored."; exit 1 ;;
esac
read -rsp "Google OAuth client secret (hidden), then press Return: " RAW; echo
CLIENT_SECRET=$(printf '%s' "$RAW" | LC_ALL=C sed $'s/\x1b\\[20[01]~//g' | LC_ALL=C tr -d '[:space:][:cntrl:]')
unset RAW
[ -n "$CLIENT_SECRET" ] || { echo "No secret given. Nothing was stored."; exit 1; }

# JSON built by Python from the environment, so quoting can't break it.
BODY=$(CLIENT_ID="$CLIENT_ID" CLIENT_SECRET="$CLIENT_SECRET" python3 -c \
  'import json, os; print(json.dumps({"clientId": os.environ["CLIENT_ID"], "clientSecret": os.environ["CLIENT_SECRET"]}))')
unset CLIENT_SECRET
if aws secretsmanager describe-secret --secret-id "$OAUTH" >/dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$OAUTH" --secret-string "$BODY" >/dev/null
else
  aws secretsmanager create-secret --name "$OAUTH" --secret-string "$BODY" >/dev/null
fi
unset BODY
echo "Stored the Google client in $OAUTH ($AWS_REGION)."

if aws secretsmanager describe-secret --secret-id "$KEY_SECRET" >/dev/null 2>&1; then
  echo "$KEY_SECRET already exists: kept as it is."
else
  aws secretsmanager create-secret --name "$KEY_SECRET" --secret-string "$(openssl rand -base64 32)" >/dev/null
  echo "Made a new connector key in $KEY_SECRET."
fi

URL=$(aws cloudformation describe-stacks --stack-name AtlasApp \
  --query "Stacks[0].Outputs[?OutputKey=='Url'].OutputValue" --output text 2>/dev/null || true)
[ -n "$URL" ] && [ "$URL" != None ] || URL="https://<your CloudFront address>"
cat <<NEXT

Next:
  1. In Google Cloud, add these authorized redirect URIs to the OAuth client:
       $URL/api/v1/auth/google/callback
       $URL/api/v1/connectors/google-drive/callback
       $URL/api/v1/connectors/google-calendar/callback
     In the same project, enable the Google Drive API and the Google Calendar API, and add
     the drive.readonly and calendar.app.created scopes to the consent screen.
  2. Set "google": true in infra/cdk.json, commit it, and deploy. The API and worker
     read the secrets when they start.
NEXT
