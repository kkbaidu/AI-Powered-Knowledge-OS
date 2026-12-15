#!/usr/bin/env bash
# Narrows what a deploy may do (ADR-032). Run by an administrator, never by CI:
#   AWS_PROFILE=atlas deploy/set-execution-policy.sh
#
# 1. Creates or updates the managed policy atlas-cfn-execution from
#    infra/policies/cfn-execution.json.
# 2. Re-bootstraps CDK so that CloudFormation's execution role has that policy instead of
#    AdministratorAccess, and carries CDK's permissions boundary, which forbids creating or
#    changing any role that does not carry the same boundary.
#
# The policy is managed here, outside every stack, on purpose: a policy that a deploy could
# edit would let a deploy grant itself anything.
#
# To undo (a deploy needs a permission the policy lacks, and a stack is stuck):
#   pnpm --filter @atlas/infra exec cdk bootstrap aws://<account>/<region> \
#     --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess
# then `aws cloudformation continue-update-rollback` or re-deploy, and add what was missing.
set -euo pipefail

REGION="${AWS_REGION:-eu-north-1}"
NAME="atlas-cfn-execution"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
ARN="arn:aws:iam::$ACCOUNT:policy/$NAME"
DOC=$(mktemp)
trap 'rm -f "$DOC"' EXIT
sed -e "s/\${ACCOUNT}/$ACCOUNT/g" -e "s/\${REGION}/$REGION/g" "$ROOT/infra/policies/cfn-execution.json" > "$DOC"

# Refuse a policy that IAM Access Analyzer finds a problem with.
findings=$(aws accessanalyzer validate-policy --region "$REGION" --policy-type IDENTITY_POLICY \
  --policy-document "file://$DOC" --query 'findings[].[findingType,issueCode]' --output text)
if [ -n "$findings" ]; then
  echo "Access Analyzer findings; nothing changed:" >&2
  echo "$findings" >&2
  exit 1
fi

if aws iam get-policy --policy-arn "$ARN" >/dev/null 2>&1; then
  # A managed policy keeps at most five versions: drop the oldest non-default one first.
  versions=$(aws iam list-policy-versions --policy-arn "$ARN" \
    --query 'Versions[?!IsDefaultVersion].VersionId' --output text)
  count=$(wc -w <<<"$versions")
  if [ "$count" -ge 4 ]; then
    oldest=$(tr '\t' '\n' <<<"$versions" | sort -V | head -1)
    aws iam delete-policy-version --policy-arn "$ARN" --version-id "$oldest"
  fi
  aws iam create-policy-version --policy-arn "$ARN" --policy-document "file://$DOC" --set-as-default \
    --query 'PolicyVersion.VersionId' --output text | sed 's/^/Policy updated: /'
else
  aws iam create-policy --policy-name "$NAME" --policy-document "file://$DOC" \
    --description "What CloudFormation may do when deploying Atlas (ADR-032)" --query 'Policy.PolicyName' --output text \
    | sed 's/^/Policy created: /'
fi

# From an empty folder: inside infra/ the CLI would first synthesize the app, which needs an
# image tag that has nothing to do with bootstrapping.
CDK="$ROOT/infra/node_modules/.bin/cdk"
cd "$(mktemp -d)"
"$CDK" bootstrap "aws://$ACCOUNT/$REGION" \
  --cloudformation-execution-policies "$ARN" \
  --example-permissions-boundary
echo "CloudFormation now deploys with $NAME, inside CDK's permissions boundary."
