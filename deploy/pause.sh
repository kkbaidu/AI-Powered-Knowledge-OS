#!/usr/bin/env bash
# Pauses Atlas while nobody is using it (ADR-034):
#   AWS_PROFILE=atlas deploy/pause.sh
#
# 1. Records the pause in the SSM parameter /atlas/paused, with each service's scaling
#    limits. From then on, Deploy to AWS refuses to run, and deploy/resume.sh knows what
#    to restore.
# 2. Mutes the atlas-* alarms: with no tasks, "API down" is the point, not news.
# 3. Scales the API, web app and worker to zero tasks, through their scaling limits so
#    autoscaling can't bring them back.
# 4. Stops Postgres. AWS starts a stopped instance again by itself after 7 days.
#
# Still billed while paused: the load balancer and its two public addresses, Valkey
# (which can't be stopped), storage and secrets. About $1.35 a day instead of $3.25.
# Data stays where it is: the database is stopped, not deleted, and the queues stay in Valkey.
set -euo pipefail

export AWS_REGION="${AWS_REGION:-eu-north-1}"
PARAMETER=/atlas/paused

output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
CLUSTER=$(output AtlasApp ClusterName)
DATABASE=$(output AtlasData DatabaseIdentifier)

stop_database() {
  local status
  status=$(aws rds describe-db-instances --db-instance-identifier "$DATABASE" --query 'DBInstances[0].DBInstanceStatus' --output text)
  if [ "$status" = available ]; then
    aws rds stop-db-instance --db-instance-identifier "$DATABASE" >/dev/null
    echo "Postgres stopping. AWS starts it again by itself on $(date -u -v+7d +%Y-%m-%d 2>/dev/null || date -u -d '+7 days' +%Y-%m-%d); run this script again then."
  else
    echo "Postgres is $status."
  fi
}

# Already paused: only stop Postgres again, in case AWS restarted it after 7 days.
if STATE=$(aws ssm get-parameter --name "$PARAMETER" --query Parameter.Value --output text 2>/dev/null); then
  echo "Already paused since $(jq -r .pausedAt <<<"$STATE")."
  stop_database
  exit 0
fi

TARGETS=$(aws application-autoscaling describe-scalable-targets --service-namespace ecs \
  --query "ScalableTargets[?starts_with(ResourceId, 'service/$CLUSTER/')].{resourceId: ResourceId, min: MinCapacity, max: MaxCapacity}" \
  --output json)
[ "$(jq length <<<"$TARGETS")" -gt 0 ] || { echo "No scalable services found in $CLUSTER" >&2; exit 1; }
ALARMS=$(aws cloudwatch describe-alarms --alarm-name-prefix atlas- --query 'MetricAlarms[].AlarmName' --output text)

# First, so that a deploy started from here on refuses to run.
aws ssm put-parameter --name "$PARAMETER" --type String --overwrite \
  --value "$(jq -nc --argjson targets "$TARGETS" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{pausedAt: $at, targets: $targets}')" >/dev/null
echo "Paused flag set: deploys now refuse to run."

# shellcheck disable=SC2086 # one argument per alarm name
aws cloudwatch disable-alarm-actions --alarm-names $ALARMS
echo "Alarms muted: $(wc -w <<<"$ALARMS" | tr -d ' ')"

SERVICES=()
while read -r id; do
  aws application-autoscaling register-scalable-target --service-namespace ecs \
    --scalable-dimension ecs:service:DesiredCount --resource-id "$id" --min-capacity 0 --max-capacity 0 >/dev/null
  aws ecs update-service --cluster "$CLUSTER" --service "${id##*/}" --desired-count 0 >/dev/null
  SERVICES+=("${id##*/}")
done < <(jq -r '.[].resourceId' <<<"$TARGETS")
aws ecs wait services-stable --cluster "$CLUSTER" --services "${SERVICES[@]}"
echo "Services at 0 tasks: ${#SERVICES[@]}"

stop_database
echo "Atlas is paused. deploy/resume.sh brings it back."
