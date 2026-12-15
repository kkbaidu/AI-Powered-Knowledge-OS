#!/usr/bin/env bash
# Stores the Gemini API key in AWS Secrets Manager (atlas/gemini-api-key) and, if the app is
# deployed, restarts the API and worker so they read it: ECS injects secrets only at start.
#
#   deploy/set-gemini-key.sh
#
# The key is read without echo and is never printed, logged or written to disk. Two lessons
# from the first deploy (ADR-028) are built in:
#   - A terminal paste can add invisible bracketed-paste markers and line breaks. Stored as
#     they are, the key is not a valid HTTP header ("invalid x-goog-api-key header"). They
#     are stripped; every printable character is kept, as newer keys are not just [A-Za-z0-9_-].
#   - The key is checked with Google before it is stored, so a bad key fails here, not in
#     the worker an hour later.
set -euo pipefail
export AWS_PROFILE="${AWS_PROFILE:-atlas}" AWS_REGION="${AWS_REGION:-eu-north-1}"
SECRET=atlas/gemini-api-key

read -rsp "Paste the Gemini API key (hidden), then press Return: " RAW; echo
KEY=$(printf '%s' "$RAW" | LC_ALL=C sed $'s/\x1b\\[20[01]~//g' | LC_ALL=C tr -d '[:space:][:cntrl:]')
unset RAW
echo "Key length after cleaning: ${#KEY} characters."

BODY=$(mktemp)
trap 'rm -f "$BODY"' EXIT
code=$(curl -s -o "$BODY" -w '%{http_code}' -H "x-goog-api-key: $KEY" \
  https://generativelanguage.googleapis.com/v1beta/models)
if [ "$code" != 200 ]; then
  unset KEY
  # Google's reason never contains the key.
  reason=$(python3 -c 'import json,sys; e=json.load(open(sys.argv[1])).get("error",{}); print(e.get("status",""), "-", e.get("message",""))' "$BODY" 2>/dev/null || true)
  echo "Google did not accept this key (HTTP $code): $reason"
  echo "Nothing was stored."
  exit 1
fi
echo "Google accepted the key."

if aws secretsmanager describe-secret --secret-id "$SECRET" >/dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$SECRET" --secret-string "$KEY" >/dev/null
else
  aws secretsmanager create-secret --name "$SECRET" --secret-string "$KEY" >/dev/null
fi
unset KEY
echo "Stored in $SECRET ($AWS_REGION)."

# Restart what reads the key, if it is deployed. The first deploy has nothing to restart.
CLUSTER=$(aws cloudformation describe-stacks --stack-name AtlasApp \
  --query "Stacks[0].Outputs[?OutputKey=='ClusterName'].OutputValue" --output text 2>/dev/null || true)
if [ -z "$CLUSTER" ] || [ "$CLUSTER" = None ]; then
  echo "AtlasApp is not deployed; nothing to restart."
  exit 0
fi
for service in $(aws ecs list-services --cluster "$CLUSTER" --query 'serviceArns' --output text); do
  case "$service" in
    *ApiService* | *WorkerService*)
      aws ecs update-service --cluster "$CLUSTER" --service "$service" --force-new-deployment >/dev/null
      echo "Restarting ${service##*/}"
      ;;
  esac
done
echo "Waiting for the new tasks (a few minutes)..."
aws ecs wait services-stable --cluster "$CLUSTER" \
  --services $(aws ecs list-services --cluster "$CLUSTER" --query 'serviceArns' --output text | tr '\t' '\n' | grep -E 'ApiService|WorkerService')
echo "Done: the API and worker use the new key."
