# ADR-028: Deploying to AWS

Status: Accepted, deployed 2026-12-14 · Date: 2026-12-14

## Context
The images are published and signed (ADR-026), but they only run on a laptop. A deployment
needs managed Postgres with pgvector, Redis for the queues, object storage, HTTPS, and a
way to run migrations before each new version takes traffic. It also has to stay cheap,
because this is a portfolio project that is up for demos rather than all the time.

## What it does
`infra/` is a CDK app (TypeScript) with two stacks in eu-north-1:

- **AtlasData**, protected from deletion, holding everything that stores data:
  - **VPC:** two zones, public subnets, isolated data subnets, no NAT gateway.
  - **RDS Postgres 17:** t4g.micro, encrypted, TLS required, 7-day backups, deletion protection, snapshot on delete.
  - **ElastiCache Valkey 8:** t4g.micro, TLS, an AUTH token, `noeviction`.
  - **S3 bucket:** private, encrypted, TLS only, kept on delete.
  - **Secrets:** generated database password, cache token and JWT signing key.
- **AtlasApp**, holding nothing that cannot be recreated:
  - **ECS Fargate services:** the API, the web app, and the worker on Fargate Spot, running the published `sha-<commit>` images.
  - **Release step:** a one-off ECS task, started by a CDK trigger, that runs migrations before the API and worker update.
  - **Load balancer:** reachable only from CloudFront.
  - **CloudFront:** HTTPS on its own `*.cloudfront.net` address.
- **API changes, all opt-in (local development unchanged):**
  - `S3_BUCKET` switches storage from MinIO to S3, using the task's IAM role.
  - `POSTGRES_SSL=true` turns on verified TLS. The image carries Amazon RDS's certificate authorities.
  - `REDIS_TLS=true` and `REDIS_PASSWORD` cover ElastiCache. Every Redis client and BullMQ queue now connects through one function.
- **Tests:** template tests check the properties that keep the data private. CI runs them offline, with no AWS credentials.

## Request path
```
browser ──HTTPS──▶ CloudFront ──HTTP + X-Origin-Verify──▶ ALB ─┬─ /api/v1/* ─▶ API  (4000)
                                                               └─ /*        ─▶ web  (3000)
API, worker, release ──TLS──▶ RDS Postgres, ElastiCache Valkey;  IAM role ──▶ S3
```
The web image's built-in rewrite (`/api/v1` → `http://api:4000`) is never used on AWS: the
load balancer sends API paths straight to the API.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| ECS Fargate | Runs the images CI already scans and signs, with no servers to patch; a service per role scales on its own | More per vCPU than EC2. One small EC2 instance running `compose.production.yml` would cost about $20 a month, but with no managed database, backups or rolling deploys |
| Data in its own stack, protected | Redeploying, or deleting, the app can never touch a database or the documents. Termination protection, deletion protection and retain/snapshot policies all have to be removed on purpose | Tearing everything down takes deliberate steps (see below) |
| No NAT gateway: containers in public subnets with public IPs | A NAT gateway is $34 a month plus traffic. The containers need outbound access (ghcr.io, Gemini), and their security group admits only the load balancer | Five public IPv4 addresses at $3.65 each. Move to private subnets with NAT or VPC endpoints when there is more than one of each service |
| Data in isolated subnets, with security groups that start empty | Postgres and Valkey have no route to the internet. Only the app's security group is admitted, by rules declared in the app stack, so the data stack never depends on the app stack | None |
| CloudFront in front, without a domain | HTTPS (which the Secure refresh cookie needs) without buying a domain or a certificate. Free at this traffic | The default certificate fixes the TLS policy. A custom domain with ACM later |
| ALB admits CloudFront's address list, plus a secret header | The managed prefix list admits every CloudFront distribution, including other people's. A header only ours sends, checked by every listener rule, narrows it to ours; anything else gets 403 | The header value is visible to anyone who can read the distribution's config in this account |
| `TRUST_PROXY_HOPS=2` | CloudFront appends the client, then the ALB appends CloudFront. Two hops from the right is the real client; anything a client puts further left is ignored | Must change if a hop is added or removed |
| Verified TLS to Postgres; RDS certificate bundle in the repository | Encrypting without checking the certificate stops eavesdropping, not impersonation. The bundle is committed, so a build never downloads trust from the network | The bundle must be refreshed when AWS adds authorities |
| AUTH token on Valkey as well as the security group | Defense in depth: reaching port 6379 is not enough on its own | One more secret |
| Release as a CDK trigger, before the API and worker | Migrations finish before new code runs. A failed migration fails the deploy and leaves the running version alone. Re-runs whenever the task definition changes, that is, every new image | Up to 15 minutes, the Lambda limit, for a migration |
| Worker on Fargate Spot | About 70% cheaper. An interruption is a SIGTERM with two minutes' notice, and a document job in progress is retried with its attempts counted (ADR-011) | Delays ingestion if Spot capacity runs out |
| Immutable image tags only (`sha-<commit>`) | The deploy names exactly what runs, and ECS replaces tasks when the tag changes. The app refuses to synthesize without one | None |
| Gemini key made by hand, read by name | The key is a person's own secret, and the worker exits without one, so the stack does not invent a placeholder that would crash-loop | One manual step before the first deploy |
| `cdk.context.json` not committed | It would put the AWS account id in a public repository. Lookups are redone at synth, which needs credentials anyway | Synth needs AWS credentials (the template tests do not) |
| Container Insights and Performance Insights off | Cost; the apps already emit OpenTelemetry (ADR-023) | Turn them on when diagnosing |

## Cost estimate
eu-north-1 on-demand prices from the AWS Price List API, 730 hours a month, before any free
tier or credits:

| Item | Size | Per month |
|---|---|---|
| API (Fargate) | 0.5 vCPU, 1 GB | $19.80 |
| Web (Fargate) | 0.25 vCPU, 0.5 GB | $9.90 |
| Worker (Fargate Spot) | 0.5 vCPU, 1 GB, ~70% off | ~$6 |
| Postgres (RDS) | db.t4g.micro + 20 GB gp3 | $14.10 |
| Valkey (ElastiCache) | cache.t4g.micro | $11.70 |
| Load balancer | hours + ~1 LCU | ~$23 |
| Public IPv4 | 5 addresses | $18.25 |
| Secrets Manager | 5 secrets | $2 |
| CloudWatch Logs, S3, CloudFront | low traffic | ~$2 |
| **Total** | | **~$107 a month, about $0.15 an hour** |

Deleting the app stack between demos stops the containers, load balancer and IP charges
(about $77 of it). The database, cache and bucket keep costing about $28 a month.

## First deploy
1. Merge to `main`, so the publish workflow publishes images that include the API changes.
   Note the `sha-<commit>` tag.
2. Store the Gemini key yourself with `deploy/set-gemini-key.sh`; Claude never handles it.
   The script reads the key hidden, strips what a paste adds, checks the key with Google, and
   stores it only if Google accepts it. Run again later, it replaces the key and restarts the
   API and worker.
3. Bootstrap CDK once in the account and region. This creates a staging bucket, an ECR
   repository and deploy roles:
   `AWS_PROFILE=atlas pnpm --filter @atlas/infra cdk bootstrap aws://<account>/eu-north-1`
4. Review, then deploy:
   `AWS_PROFILE=atlas pnpm --filter @atlas/infra cdk diff -c imageTag=sha-<commit>`, then
   `... cdk deploy --all -c imageTag=sha-<commit>`.
5. Check it: `deploy/smoke.sh <Url output>`.
6. Create the first account and organization with `deploy/create-account.sh`. The database
   is new, so local accounts do not exist there, and the web app has no sign-up screen yet.
   The script finds the URL from the stack, asks for the details (the password hidden),
   and makes you Owner. Invite everyone else from the app.

### What went wrong the first time (2026-12-14)
- **The Gemini key was stored broken.** It was stored with `read -rs` and a paste. The terminal's
  bracketed-paste markers ended up in the secret, so every Gemini call failed in Node's
  fetch with `invalid x-goog-api-key header`, and the first document failed after three
  attempts. The first fix was too strict: it kept only `[A-Za-z0-9_-]`, cut a character out of the
  53-character key (newer AI Studio keys are not the classic 39-character format), and
  Google answered 400. `set-gemini-key.sh` now strips only whitespace, control characters
  and paste markers, and checks the key before storing it.
- **A changed secret needs a restart.** ECS reads secrets when a task starts, so a running
  task keeps the old value until it is replaced. The script restarts the API and worker
  itself.
- **No account on the new database.** Signing in failed with "Invalid email or password"
  because the AWS database is new. Hence `create-account.sh`.

**Tearing down:** `cdk destroy AtlasApp` removes everything that runs. Removing the data
needs three deliberate steps:
1. Turn off termination protection on AtlasData.
2. Turn off deletion protection on the database.
3. Destroy AtlasData. The database leaves a final snapshot, and the bucket is kept.

## Known limitations
- One task per service in one zone's worth of capacity, and a single-AZ database: no high availability.
- No WAF yet. Alarms and autoscaling arrived later, in ADR-030.
- Deploys from CI arrived later, in ADR-029 (GitHub OIDC). The steps above still work from a laptop.
- Database password rotation is not set up.
- The images are amd64 only; Graviton would be about 20% cheaper.
- Observability export (OTLP) is not wired to a backend on AWS.

## Interview notes
- *Why two stacks?* Different lifecycles. The app changes on every deploy and can be thrown
  away; the data must survive mistakes. Separate stacks, with protection on the data one,
  make "delete the app" a safe operation.
- *How do migrations run?* A one-off ECS task, using the same image and settings, started by
  a CDK trigger before the services update. Nothing migrates at boot, so several API tasks
  starting together cannot race.
- *How is the load balancer protected without a WAF?* At the network level, CloudFront's
  managed prefix list. At the request level, a secret header, so another person's
  CloudFront distribution cannot reach it either.
- *Why public subnets for containers?* Cost: a NAT gateway costs more than the containers
  here. The security group is what matters, and it admits only the load balancer.
- *How do containers get secrets?* ECS reads them from Secrets Manager at task start and
  injects them as environment variables. They never appear in the template, the image or
  the repository.
