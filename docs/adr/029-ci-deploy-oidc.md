# ADR-029: Deploying from GitHub Actions with OIDC

Status: Accepted · Date: 2026-12-15

## Context
The first AWS deploy (ADR-028) ran from a laptop, with the `atlas` profile. That works, but:
- It depends on one machine's session, which expires.
- It leaves no record of who deployed what.
- It invites the usual fix of an access key stored as a repository secret: a long-lived credential that never expires and is one leaked log away from someone else's AWS bill.

## What it does
- **`AtlasCi` stack:** a GitHub OIDC identity provider in the AWS account, and one role, `atlas-github-deploy`.
- **The role's trust:** AWS lets a job become this role only when GitHub's signed token says the job runs in this repository's `production` environment.
- **The role's permissions:** it can only become CDK's own bootstrap roles, the same thing `cdk deploy` does from a laptop.
- **`deploy.yml`**, run by hand with an image tag:
  1. Checks the tag's format.
  2. Verifies both images were built and signed by this repository's `publish.yml` (ADR-026).
  3. Gets credentials through OIDC.
  4. Writes `cdk diff` to the run's summary.
  5. Deploys `AtlasData` and `AtlasApp`, with the release task running the migrations first.
  6. Smoke-tests the CloudFront URL.

```
GitHub job (environment: production)
   │ 1. OIDC token, signed by GitHub: repo, environment, run
   ▼
AWS STS ── checks signature, audience, subject ──▶ atlas-github-deploy (1 hour)
   │ 2. sts:AssumeRole
   ▼
cdk-hnb659fds-deploy-role ──▶ CloudFormation (execution role) ──▶ AtlasData, AtlasApp
```

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| OIDC instead of an access key secret | Nothing long-lived exists to leak. Each run gets credentials that expire within an hour, and CloudTrail shows which run used them | A one-time setup: the provider and the role |
| Trust bound to the exact subject `repo:<owner>@<owner id>/<repo>@<repo id>:environment:production`, with `StringEquals` | A fork, a pull request, or a workflow on another branch that does not use the environment gets a different subject and is refused. A wildcard (`repo:x/*`) is the classic mistake that lets any branch deploy. The numeric ids come from GitHub's immutable subjects: a repository deleted and re-created under the same name gets new ids, so it does not inherit the trust | Renaming the environment means updating the stack |
| The environment's rules guard the trust | The subject proves only that the job ran in `production`. The environment's settings (deploy only from `main`, optionally a required reviewer) decide who can get there | Set in GitHub's settings, not in code: they must be checked by hand |
| The role may only become CDK's bootstrap roles | What a deploy can change is decided in one place, CloudFormation's execution role, exactly as from a laptop. Stealing this role's credentials gains nothing beyond what a deploy could do | The execution role is still AdministratorAccess (the bootstrap default). Narrow it with `--cloudformation-execution-policies` later |
| Provenance check before deploying | Only images that this repository's publish workflow built, scanned and signed reach AWS. An image pushed to the registry any other way, even under a valid tag, fails here | A few seconds per run |
| Manual trigger, image tag as the input | Deploying costs money and changes a live system, so a person chooses when. The tag is the one immutable name for what runs | No continuous deployment. Trigger it after publish once there are real users and alarms |
| `cdk diff` in the run summary | The record of what each deploy changed lives next to who ran it | The summary is not an approval gate; a required reviewer on the environment is |
| One deploy at a time, never cancelled | An interrupted CloudFormation update is worse than one that waits | Deploys queue |
| The AtlasCi stack is deployed by hand | The role cannot create itself (a chicken-and-egg problem). It has no dependency on the other stacks | One manual `cdk deploy AtlasCi` per account |

## Setting it up (once)
1. Look up how GitHub names the repository in its tokens, and put that `sub_claim_prefix` in
   `githubSubjectPrefix` in `infra/bin/atlas.ts`:
   `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`
   With immutable subjects it reads `repo:owner@<id>/repo@<id>`; otherwise `repo:owner/repo`.
2. Deploy the role, then note the `DeployRoleArn` output. This is free: an IAM provider and a role.
   `AWS_PROFILE=atlas pnpm --filter @atlas/infra cdk deploy AtlasCi -c imageTag=sha-<any>`
3. In GitHub, go to Settings → Environments → New environment `production`. Set the deployment
   branches to `main` only. Optionally add yourself as a required reviewer.
4. In the same environment, add a variable `AWS_DEPLOY_ROLE_ARN` holding the role's ARN. It is
   a variable, not a secret: an ARN grants nothing on its own.
5. Deploy: Actions → Deploy to AWS → Run workflow (branch `main`), with `image_tag` set to
   `sha-<commit>` from the Publish images run.

## What went wrong the first time
The first run failed at "AWS credentials (OIDC)": `Not authorized to perform
sts:AssumeRoleWithWebIdentity`, twelve times. The role trusted
`repo:kkbaidu/AI-Powered-Knowledge-OS:environment:production`, but this repository uses
GitHub's immutable subjects, so the token said
`repo:kkbaidu@102754766/AI-Powered-Knowledge-OS@1408731976:environment:production`. STS was
right to refuse: `StringEquals` compares the whole string. The repository's subject format,
from `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`, is now what the stack is
given. The ids are not secrets: they appear in every public API response about the repository.

## Known limitations
- The CloudFormation execution role is still the bootstrap default, AdministratorAccess.
- Every deploy's smoke test registers a `smoke-…@example.com` account in the production database.
- The account id appears in the role's ARN, which is stored as a GitHub variable. That is fine, since an account id is not a secret, but it is visible to anyone with access to the repository's settings.
- No automatic rollback to a previous tag. To go back, run the workflow again with the older tag. The database migrations must stay backward-compatible for that to be safe (ADR-011).

## Interview notes
- *How does OIDC federation work?* The job asks GitHub for a JWT signed with GitHub's key.
  The JWT carries claims: the audience, and a subject naming the repository and environment. STS checks the
  signature against the provider registered in IAM, checks the claims against the role's
  trust policy, and returns temporary credentials. No secret is shared at any point.
- *What is the most common mistake?* A trust condition that is too loose: `StringLike`
  with `repo:org/*`, or no subject condition at all. Then any repository, or any branch,
  that can mint a token for the audience can become the role.
- *Why not let the role deploy directly?* Then its own policy would have to list every
  permission a deploy needs, and that list drifts. Going through CDK's roles keeps one
  definition of what a deploy can do, and it is the same for laptops and CI.
- *Why verify provenance at deploy time, when publishing already scanned the image?* Tags can be
  pushed by anyone with write access to the package. The attestation proves this exact
  digest came from this repository's publish workflow.
