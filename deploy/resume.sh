#!/usr/bin/env bash
# Brings a paused Atlas back (ADR-034):
#   AWS_PROFILE=atlas deploy/resume.sh
#
# The reverse of deploy/pause.sh, in the reverse order: Postgres first, since the services
# can't start without it; then each service's scaling limits as they were before the
# pause; then the alarms, once they agree everything is up; then the pause flag, which lets
# deploys run again. Ends with the read-only smoke test.
set -euo pipefail

export AWS_REGION="${AWS_REGION:-eu-north-1}"
PARAMETER=/atlas/paused
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if ! STATE=$(aws ssm get-parameter --name "$PARAMETER" --query Parameter.Value --output text 2>/dev/null); then
  echo "Not paused."
  exit 0
fi

output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
CLUSTER=$(output AtlasApp ClusterName)
DATABASE=$(output AtlasData DatabaseIdentifier)
URL=$(output AtlasApp Url)
STARTED=$(date -u +%s)
echo "Paused since $(jq -r .pausedAt <<<"$STATE")."

STATUS=$(aws rds describe-db-instances --db-instance-identifier "$DATABASE" --query 'DBInstances[0].DBInstanceStatus' --output text)
if [ "$STATUS" = stopping ]; then
  echo "Postgres is still stopping; waiting for it to stop first..."
  while [ "$(aws rds describe-db-instances --db-instance-identifier "$DATABASE" --query 'DBInstances[0].DBInstanceStatus' --output text)" = stopping ]; do sleep 20; done
  STATUS=stopped
fi
[ "$STATUS" = stopped ] && aws rds start-db-instance --db-instance-identifier "$DATABASE" >/dev/null
echo "Waiting for Postgres..."
aws rds wait db-instance-available --db-instance-identifier "$DATABASE"

SERVICES=()
while IFS=$'\t' read -r id min max; do
  aws application-autoscaling register-scalable-target --service-namespace ecs \
    --scalable-dimension ecs:service:DesiredCount --resource-id "$id" --min-capacity "$min" --max-capacity "$max" >/dev/null
  SERVICES+=("${id##*/}")
done < <(jq -r '.targets[] | [.resourceId, .min, .max] | @tsv' <<<"$STATE")
echo "Waiting for ${#SERVICES[@]} services..."
aws ecs wait services-stable --cluster "$CLUSTER" --services "${SERVICES[@]}"

# Unmute only once no alarm is still in ALARM from the pause, so the first email after a
# resume is about something new. Alarms need a few minutes of healthy data to clear.
ALARMS=$(aws cloudwatch describe-alarms --alarm-name-prefix atlas- --query 'MetricAlarms[].AlarmName' --output text)
for _ in $(seq 1 30); do
  firing=$(aws cloudwatch describe-alarms --alarm-name-prefix atlas- --state-value ALARM --query 'MetricAlarms[].AlarmName' --output text)
  [ -z "$firing" ] && break
  sleep 20
done
# shellcheck disable=SC2086 # one argument per alarm name
aws cloudwatch enable-alarm-actions --alarm-names $ALARMS
[ -n "$firing" ] && echo "Alarms unmuted, but still firing after 10 minutes: $firing" >&2
[ -z "$firing" ] && echo "Alarms unmuted, all OK."

aws ssm delete-parameter --name "$PARAMETER"
echo "Paused flag removed: deploys can run again."

"$ROOT/deploy/smoke.sh" "$URL" --read-only
echo "Atlas is back after $(( ($(date -u +%s) - STARTED) / 60 )) minutes."
