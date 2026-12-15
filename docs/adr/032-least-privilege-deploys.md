# ADR-032: Least-privilege deploys

Status: Accepted · Date: 2026-12-15

## Context
ADR-029 left two loose ends.

- **The deploy can do anything.** GitHub's role can only become CDK's bootstrap roles. But CloudFormation's execution role, which is what actually creates and changes resources, had `AdministratorAccess`, the bootstrap default. Whoever controls a deploy controls the account: a malicious change to the CDK code, a compromised dependency that runs during synth, or a stolen session for the deploy role. They could create users or access keys, or open every bucket.
- **Every deploy writes to production.** The smoke test registered a new `smoke-…@example.com` account each time it ran.

## What it does
- **A scoped execution policy, `atlas-cfn-execution`** (`infra/policies/cfn-execution.json`), replaces `AdministratorAccess` on CloudFormation's execution role:
  - **The services Atlas uses:** EC2, ECS, ELB, Application Auto Scaling, CloudFront, RDS, ElastiCache, Secrets Manager, Logs, CloudWatch, SNS and Lambda. Nothing else: no DynamoDB, no Organizations, no IAM users.
  - **S3:** only the Atlas buckets and CDK's asset bucket.
  - **One region:** a deny on every other region, except the global services (IAM, CloudFront, STS).
  - **KMS:** only through RDS, Secrets Manager and ElastiCache, for their AWS-managed keys.
  - **IAM:** only on roles named `Atlas*` or `atlas-*`, and on GitHub's OIDC provider. Anything that grants permissions (creating a role, putting a policy on it, setting its boundary) also requires the role to carry the boundary below. A managed policy can only be attached if it's one of the two Lambda logging policies. No managed policy can be created or edited at all.
- **A permissions boundary, `atlas-permissions-boundary`** (`infra/policies/permissions-boundary.json`). Bootstrap with `--custom-permissions-boundary` puts it on the execution role.
  - It denies creating or changing any role or user that doesn't carry the same boundary.
  - It denies removing a boundary from anything.
  - It denies editing itself or the execution policy.
  - `cdk.json` sets `@aws-cdk/core:permissionsBoundary`, so every role in the three stacks carries it, including the roles CDK's custom resource providers create.
- **`deploy/set-execution-policy.sh`**, run once by an administrator:
  - checks both policies with IAM Access Analyzer. Any finding stops the execution policy. Only errors stop the boundary, whose `Allow *` is a ceiling, not a grant.
  - creates each policy, or adds a new version, keeping within IAM's five-version limit. The boundary goes first.
  - re-bootstraps CDK with both, from an empty folder so the CLI doesn't build the app.
- **A read-only smoke test in production.** `deploy/smoke.sh <url> --read-only` checks the web page, readiness, and a login as an unknown account, which must return 401. That request goes through validation, the rate limiter (Valkey) and a user lookup (Postgres), and writes nothing. The Deploy to AWS workflow uses this mode. CI's throwaway Compose stack still runs the full register-and-login check.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| How narrow | Each service named, IAM narrowed by role name and boundary | Action-level least privilege generated from CloudTrail (IAM Access Analyzer policy generation) | Action-level generation needs a CloudTrail trail and a history of every kind of change, including create and delete, which a young stack hasn't had. Service-level scoping removes most of the blast radius now. IAM is the one service where an extra action means escalation, and it's narrowed to the action. |
| Escalation guard | Our own permissions boundary | Only the execution policy, or CDK's example boundary | Without a boundary, a deploy could create an Atlas-named role with any policy, then assume it. The boundary makes "create a role with more power than the deployer's" impossible, whatever the policy allows. CDK's example boundary would do the same, but in CLI 2.1150 it can't be created (see below), and its name differs between the CLI and the template. Owning the file keeps the name, the content and the review in the repo. |
| Where the execution policy lives | A JSON file applied by an administrator's script | A resource in a CDK stack | A policy that a deploy can edit lets a deploy grant itself anything. Keeping it out of every stack means only an administrator, outside CI, can widen it. |
| Region | Explicit deny outside `eu-north-1`, except global services | Allow only | A deny can't be outweighed by a later allow. It also stops a mistaken `env` from building a copy of the stack in another region. |
| Checking it | Access Analyzer validation, template tests, and the IAM policy simulator on the expected allow and deny cases | Find out on the next deploy | A missing permission in production fails a deploy halfway. The simulator answers "would this call be allowed?" without making it. |
| Smoke test in production | Read-only | Register, then delete | There's no account-deletion endpoint, and a check that writes leaves something behind whenever it fails midway. A refused login exercises the same dependencies. |

## Rollout
The order matters: the boundary has to be on the execution role before any role can carry it.
1. Merge, so the code and `main` agree.
2. `AWS_PROFILE=atlas deploy/set-execution-policy.sh`: creates both policies and re-bootstraps.
3. Run **Deploy to AWS** with the current tag. The only change is the boundary added to each of the 12 existing roles. This deploy is also the first real test of the policy.
4. If a deploy fails for lack of a permission, CloudFormation rolls back with the same role. If even the rollback fails, re-bootstrap with `AdministratorAccess` (the command is in the script's header), finish the rollback, add the missing permission to the JSON, and run the script again.

## What went wrong on the first rollout
- **The script built the app.** Run from `infra/`, `cdk bootstrap` first synthesizes the app, which refuses to build without an image tag. The script now runs the CLI from an empty folder.
- **The example boundary couldn't be created.** With `--example-permissions-boundary`, CLI 2.1150 looks for `cdk-hnb659fds-permissions-boundary` and is meant to create it when it's missing. But IAM's SDK reports `NoSuchEntityException`, while the CLI only checks for `NoSuchEntity`, so it gives up with "not found". That name also differs from the template's own `…-<account>-<region>`, which this ADR first expected. The fix is our own boundary file, passed with `--custom-permissions-boundary`.
- Neither failure changed the bootstrap stack. Each stopped before CloudFormation was called.
- **The first deploy under the policy failed, and couldn't roll back.**
  - CloudFormation calls `cloudformation:DescribeStacks` on `AtlasData` itself, to resolve every `Fn::ImportValue` in `AtlasApp`. The policy simulator was only asked about resource APIs, so it never checked that call. The policy now allows `DescribeStacks` on `stack/Atlas*/*`, plus `ListExports`, which IAM can't scope to a resource.
  - The rollback then had to remove the boundary that the update had just added to 9 roles. That's exactly what the boundary forbids, so `AtlasApp` stopped in `UPDATE_ROLLBACK_FAILED`. The running services were never touched: their task definitions hadn't changed, and health stayed at 200.
  - Recovery without administrator access: `continue-update-rollback` skipping those 9 roles. They keep the boundary, which is the state the next deploy wants anyway. Then apply the policy and deploy again.
  - Lesson: the deploy that first adds a boundary can't roll back under that boundary. Every later deploy can, because the boundary is then already in the template on both sides.

## Known limitations
- Within the allowed services the execution role is still broad. For example, `rds:*` includes deleting the database. Deletion protection, retained resources and termination protection on `AtlasData` are what stop that.
- The boundary allows `*` apart from IAM escalation. It stops a deploy from minting administrators, but not from giving an Atlas role, say, `rds:*`.
- The lookup, file-publishing and deploy roles from the bootstrap are unchanged. They were already narrow.
- The test smoke accounts left by earlier deploys are still in the database.

## Interview notes
- *What does CloudFormation's execution role have to do with least privilege?* CDK deploys in two hops. The CI role may only assume the CDK deploy role. The deploy role passes the execution role to CloudFormation, and CloudFormation makes every API call as the execution role. Narrowing CI's own role is necessary but not enough: the execution role is the real power.
- *What is a permissions boundary?* A ceiling on what a role can do, whatever its own policies say. Effective permissions are the intersection of the role's policies and its boundary. Used here, it means: you may create roles, but only roles that are no more powerful than you.
- *Why isn't `iam:PassRole` on `*` acceptable?* Passing a role to a service lets that service act as the role. With PassRole on `*`, a deployer can hand an administrator role to a Lambda function and run code as it. Here it's limited to Atlas roles, and only to ECS tasks and Lambda.
- *How do you know the policy is enough?* You don't, until something tries the calls. Access Analyzer catches mistakes in the policy itself. The simulator checks the expected allow and deny cases. The first deploy is the real test, and there's a written rollback plan for it.
- *Why should a production smoke test be read-only?* Writes from a monitor become data nobody owns. They skew metrics, can trip limits, and a failure in the middle leaves half-made records behind.
