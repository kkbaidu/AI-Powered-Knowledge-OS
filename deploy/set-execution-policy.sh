#!/usr/bin/env bash
# Narrows what a deploy may do (ADR-032). Run by an administrator, never by CI:
#   AWS_PROFILE=atlas deploy/set-execution-policy.sh
#
# 1. Creates or updates two managed policies from infra/policies/:
#    - atlas-permissions-boundary: the ceiling on every role a deploy creates, and on
#      CloudFormation's own role. No role or user may be created or changed without it.
#    - atlas-cfn-execution: what CloudFormation may do while deploying.
# 2. Re-bootstraps CDK so that CloudFormation's execution role has atlas-cfn-execution
#    instead of AdministratorAccess, inside atlas-permissions-boundary.
#
# Both policies are managed here, outside every stack, on purpose: a policy that a deploy
# could edit would let a deploy grant itself anything.
#
# To undo (a deploy needs a permission the policy lacks, and a stack is stuck), from an
# empty folder:
#   <repo>/infra/node_modules/.bin/cdk bootstrap aws://<account>/<region> \
#     --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess
# then `aws cloudformation continue-update-rollback` or re-deploy, and add what was missing.
set -euo pipefail

REGION="${AWS_REGION:-eu-north-1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# apply <policy name> <file in infra/policies> <description> <findings that stop it>
#   The execution policy grants, so any finding stops it. The boundary only caps, so its
#   "Allow *" (a ceiling, not a grant) is expected and only errors stop it.
apply() {
  local name="$1" doc="$WORK/$1.json" arn="arn:aws:iam::$ACCOUNT:policy/$1" stop="$4"
  sed -e "s/\${ACCOUNT}/$ACCOUNT/g" -e "s/\${REGION}/$REGION/g" "$ROOT/infra/policies/$2" > "$doc"

  local findings
  findings=$(aws accessanalyzer validate-policy --region "$REGION" --policy-type IDENTITY_POLICY \
    --policy-document "file://$doc" --query "findings[?$stop].[findingType,issueCode]" --output text)
  if [ -n "$findings" ]; then
    echo "Access Analyzer findings for $name; nothing changed:" >&2
    echo "$findings" >&2
    exit 1
  fi

  if aws iam get-policy --policy-arn "$arn" >/dev/null 2>&1; then
    # A managed policy keeps at most five versions: drop the oldest non-default one first.
    local versions count oldest
    versions=$(aws iam list-policy-versions --policy-arn "$arn" \
      --query 'Versions[?!IsDefaultVersion].VersionId' --output text)
    count=$(wc -w <<<"$versions")
    if [ "$count" -ge 4 ]; then
      oldest=$(tr '\t' '\n' <<<"$versions" | sort -V | head -1)
      aws iam delete-policy-version --policy-arn "$arn" --version-id "$oldest"
    fi
    aws iam create-policy-version --policy-arn "$arn" --policy-document "file://$doc" --set-as-default \
      --query 'PolicyVersion.VersionId' --output text | sed "s/^/$name updated: /"
  else
    aws iam create-policy --policy-name "$name" --policy-document "file://$doc" \
      --description "$3" --query 'Policy.PolicyName' --output text | sed 's/$/ created/'
  fi
}

# The boundary first: the execution policy only lets roles be created inside it.
apply atlas-permissions-boundary permissions-boundary.json \
  "Ceiling for every Atlas role and for CloudFormation's deploy role (ADR-032)" "findingType=='ERROR'"
apply atlas-cfn-execution cfn-execution.json \
  "What CloudFormation may do when deploying Atlas (ADR-032)" "findingType!='SUGGESTION'"

# From an empty folder: inside infra/ the CLI would first synthesize the app, which needs an
# image tag that has nothing to do with bootstrapping.
cd "$WORK"
"$ROOT/infra/node_modules/.bin/cdk" bootstrap "aws://$ACCOUNT/$REGION" \
  --cloudformation-execution-policies "arn:aws:iam::$ACCOUNT:policy/atlas-cfn-execution" \
  --custom-permissions-boundary atlas-permissions-boundary
echo "CloudFormation now deploys with atlas-cfn-execution, inside atlas-permissions-boundary."
