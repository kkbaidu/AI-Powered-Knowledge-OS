#!/usr/bin/env bash
# Proves the database can be brought back, and measures how long it takes (ADR-033):
#   AWS_PROFILE=atlas deploy/restore-drill.sh
#
# 1. Restores the production database, as it was at its latest restorable second, into a
#    new, temporary instance (same network, security group and parameters; not public).
# 2. Runs the restore check (apps/api/src/restore-check.ts) as a one-off task with the
#    release task's image, settings and secrets, pointed at the copy. It compares the copy
#    with production and verifies every audit chain in it. Reads only, on both sides.
# 3. Deletes the copy and its backups, whatever happened, and prints the timings.
#
# Production is only read. The copy costs about $0.02 an hour while it exists (db.t4g.micro).
set -euo pipefail

REGION="${AWS_REGION:-eu-north-1}"
export AWS_REGION="$REGION"
DRILL="atlas-restore-drill-$(date -u +%Y%m%d%H%M)"

output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
seconds() { date -u +%s; }
minutes() { awk -v s="$1" 'BEGIN { printf "%dm %02ds", s / 60, s % 60 }'; }

SOURCE=$(output AtlasData DatabaseIdentifier)
TASK_DEF=$(output AtlasApp ReleaseTaskDefinition)
CLUSTER=$(output AtlasApp ClusterName)
SUBNETS=$(output AtlasApp TaskSubnets)
TASK_SG=$(output AtlasApp TaskSecurityGroup)
for v in SOURCE TASK_DEF CLUSTER SUBNETS TASK_SG; do
  [ -n "${!v}" ] && [ "${!v}" != "None" ] || { echo "Missing stack output for $v: deploy the stacks first" >&2; exit 1; }
done

read -r SUBNET_GROUP DB_SG PARAMS SOURCE_HOST POINT < <(aws rds describe-db-instances --db-instance-identifier "$SOURCE" \
  --query 'DBInstances[0].[DBSubnetGroup.DBSubnetGroupName, VpcSecurityGroups[0].VpcSecurityGroupId, DBParameterGroups[0].DBParameterGroupName, Endpoint.Address, LatestRestorableTime]' \
  --output text)

cleanup() {
  echo "Deleting $DRILL and its backups..."
  aws rds delete-db-instance --db-instance-identifier "$DRILL" --skip-final-snapshot --delete-automated-backups >/dev/null 2>&1 || true
  aws rds wait db-instance-deleted --db-instance-identifier "$DRILL" 2>/dev/null || true
  echo "Deleted."
}
trap cleanup EXIT

STARTED=$(seconds)
echo "Restoring $SOURCE as it was at $POINT into $DRILL..."
aws rds restore-db-instance-to-point-in-time \
  --source-db-instance-identifier "$SOURCE" --target-db-instance-identifier "$DRILL" \
  --restore-time "$POINT" --db-instance-class db.t4g.micro --no-multi-az --no-publicly-accessible \
  --db-subnet-group-name "$SUBNET_GROUP" --vpc-security-group-ids "$DB_SG" --db-parameter-group-name "$PARAMS" \
  --no-deletion-protection --tags Key=purpose,Value=restore-drill >/dev/null
aws rds wait db-instance-available --db-instance-identifier "$DRILL"
RESTORED=$(seconds)
DRILL_HOST=$(aws rds describe-db-instances --db-instance-identifier "$DRILL" \
  --query 'DBInstances[0].Endpoint.Address' --output text)
echo "Available after $(minutes $((RESTORED - STARTED))). Checking the copy..."

OVERRIDES=$(jq -n --arg host "$DRILL_HOST" --arg source "$SOURCE_HOST" --arg point "$POINT" '{containerOverrides: [{
  name: "Release",
  command: ["node", "dist/restore-check.js"],
  environment: [{name: "POSTGRES_HOST", value: $host}, {name: "RESTORE_SOURCE_HOST", value: $source}, {name: "RESTORE_POINT", value: $point}]
}]}')
TASK=$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$TASK_DEF" --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$TASK_SG],assignPublicIp=ENABLED}" \
  --overrides "$OVERRIDES" --query 'tasks[0].taskArn' --output text)
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK"
CHECKED=$(seconds)
CODE=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --query 'tasks[0].containers[0].exitCode' --output text)

LOG_GROUP=$(aws ecs describe-task-definition --task-definition "$TASK_DEF" \
  --query 'taskDefinition.containerDefinitions[0].logConfiguration.options."awslogs-group"' --output text)
aws logs get-log-events --log-group-name "$LOG_GROUP" --log-stream-name "release/Release/${TASK##*/}" \
  --start-from-head --query 'events[].message' --output json | jq -r '.[] | (fromjson? | .msg) // .'

POINT_AGE=$((STARTED - $(date -u -j -f "%Y-%m-%dT%H:%M:%S" "${POINT%%+*}" +%s 2>/dev/null || date -u -d "$POINT" +%s)))
echo
echo "Data at risk (start of drill minus restore point): $(minutes "$POINT_AGE")"
echo "Restore until the copy was available:              $(minutes $((RESTORED - STARTED)))"
echo "Restore until the copy was verified:               $(minutes $((CHECKED - STARTED)))"
if [ "$CODE" != 0 ]; then
  echo "RESTORE CHECK FAILED (exit $CODE)" >&2
  exit 1
fi
echo "Restore drill passed."
