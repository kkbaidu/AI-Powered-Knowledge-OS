# Atlas — AI-Powered Knowledge OS

A multi-tenant knowledge platform: upload documents, search them with hybrid retrieval, and chat with citations. Built as a learning project, so every non-obvious decision is written down as an ADR.

**Status:** Foundation and authentication are done, and organizations have tenant isolation, permission checks, member management, invitations, workspaces and document upload. A background worker extracts each document's text, splits it into chunks and embeds them with Gemini, and hybrid search finds chunks by meaning and by keyword. AI chat answers questions from those chunks, streaming the answer with citations, and an evaluation measures both on the repository's own docs. A Next.js web app signs up and signs in, creates organizations and switches between them, invites people by email with a role and lets them join from the link, manages members and their roles, streams answers and shows each citation's source, and manages workspaces and their documents: upload, processing status, download and delete, plus each workspace's name, visibility, members and archiving. Agents run a hand-written tool-calling loop over the documents, with the caller's permissions and hard step limits, and pause for a person's approval before saving anything; they can be run from the web app, or switched on to run by themselves on each new document in a workspace. OpenTelemetry traces follow each request through the API, the queue and the worker, with metrics for latency, tokens, search and queues. Production images for the API, worker and web app run behind Caddy, with migrations in a release step, and CI builds, smoke-tests and scans them; merges to main publish them, signed, to GitHub Container Registry. A CDK app describes the AWS deployment (ECS Fargate, RDS with pgvector, ElastiCache, S3, CloudFront). An append-only, hash-chained audit log records who changed what, written with each change, and admins read and verify it in the web app. See [docs/architecture](docs/architecture/) for what exists versus what is planned.

## Stack

Node 22 · TypeScript · Express 5 · PostgreSQL 16 + pgvector · Drizzle ORM · Redis + BullMQ · MinIO (S3) · Gemini embeddings · Zod · pino · Vitest · pnpm workspaces · GitHub Actions

## Quick start

Requires Node 22+, pnpm, and Docker.

```bash
pnpm install
cp .env.example .env                          # local dev values; add GEMINI_API_KEY for the worker
docker compose up -d postgres redis minio mailpit
pnpm --filter @atlas/api db:migrate           # creates the schema and enables pgvector
pnpm --filter @atlas/api db:seed              # permissions; run again after pulling (idempotent)
pnpm --filter @atlas/api storage:init         # creates the document bucket (safe to repeat)
pnpm dev                                      # API on :4000, the worker, and the web app on http://localhost:3000
```

Open http://localhost:3000 and create an account, then open the confirmation link from the
email and create an organization. Invite people from Team, in the menu on the organization's
name at the foot of the sidebar. Emails never leave your machine: Mailpit catches them all,
and shows them at http://localhost:8025 (ADR-036). The worker sends them, so run it too
(`pnpm dev` does).

Sign in with Google (optional, ADR-039): in Google Cloud, under APIs & Services → Credentials,
create an OAuth client ID of type "Web application" with the authorized redirect URI
`http://localhost:3000/api/v1/auth/google/callback`. Put its ID and secret in `.env` as
`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and restart the API. Without them, the button
doesn't show.

Google Drive folders and Google Calendar (optional, ADR-043 and ADR-058) use the same OAuth
client. In the same Google Cloud project:

1. Enable the API under APIs & Services → Library.
2. Add the scope to the consent screen, under Data Access.
3. Add the redirect URI to the OAuth client.
4. Add the Google accounts you'll connect as test users, under Audience.

| | API | Scope | Redirect URI |
|---|---|---|---|
| Drive | Google Drive API | `https://www.googleapis.com/auth/drive.readonly` | `http://localhost:3000/api/v1/connectors/google-drive/callback` |
| Calendar | Google Calendar API | `https://www.googleapis.com/auth/calendar.app.created` | `http://localhost:3000/api/v1/connectors/google-calendar/callback` |

Then set `CONNECTOR_SECRET_KEY` in `.env` to the output of `openssl rand -base64 32`, and
restart the API and the worker. Google can take a few minutes to apply a change. If it answers
`redirect_uri_mismatch`, the URI on the client isn't exactly the one above.

Traces and metrics (optional, ADR-023):

```bash
docker compose --profile observability up -d  # Grafana, Tempo and Prometheus on http://localhost:3001
# then set OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 in .env and restart pnpm dev
```

Check it is up:

```bash
curl localhost:4000/api/v1/health/live        # process is alive
curl localhost:4000/api/v1/health/ready       # Postgres and Redis reachable
```

## Running the production images

The same images a deploy would use, beside development and without touching its data (ADR-024):

```bash
cp .env.example .env.production               # set real secrets, and GEMINI_API_KEY for the worker
docker compose -f compose.production.yml --env-file .env.production up -d --build
deploy/smoke.sh http://localhost:8080         # then open http://localhost:8080
```

Each merge to `main` publishes both images to GitHub Container Registry, once they pass a
vulnerability scan, with a signed record of how each was built and what it contains (ADR-026):

```bash
docker pull ghcr.io/kkbaidu/atlas-api:main     # or :sha-<commit>; atlas-web likewise
gh attestation verify oci://ghcr.io/kkbaidu/atlas-api:main --owner kkbaidu
```

## Deploying to AWS

> **Not running at the moment.** Both stacks were deleted on 2026-12-16 while the product
> is built locally, and the data is kept in a snapshot. Everything below still applies.
> Going live again is a deploy plus a few steps in ADR-035.

`infra/` deploys those images to AWS (eu-north-1) with CDK: ECS Fargate behind a load
balancer and CloudFront, RDS Postgres with pgvector, ElastiCache Valkey and S3. It costs
about $0.15 an hour while running. ADR-028 has the design, the cost breakdown and the
first-deploy steps:

```bash
pnpm --filter @atlas/infra test                                       # template checks, no AWS needed
AWS_PROFILE=atlas pnpm --filter @atlas/infra cdk diff -c imageTag=sha-<commit>
```

Deploys run from GitHub Actions: **Deploy to AWS → Run workflow** with an image tag. The job
holds no AWS key. It gets an hour's credentials through OIDC, verifies the images' signatures,
deploys and smoke-tests (ADR-029). CloudFormation deploys with a scoped policy inside a
permissions boundary, not as an administrator, and the production smoke test writes nothing
(ADR-032; an administrator applies the policy with `deploy/set-execution-policy.sh`).

Ten CloudWatch alarms email the `atlas-alarms` topic when users would notice something: 5xx
errors, slow responses, no healthy task, a missing worker, a stuck queue, or Postgres or Valkey running out
of room. A dashboard called `Atlas` shows the rest. The API and web scale on CPU between one
task and a small ceiling (ADR-030, which also has the one-time email subscription). The
worker scales from 1 to 3 tasks on its queue backlog, and a task with a job running is
protected from scale-in, so no agent run is cut off (ADR-031).

Postgres keeps 7 days of point-in-time recovery, even if the instance is deleted, and
deleted or overwritten documents stay recoverable for 30 days. `deploy/restore-drill.sh`
restores production into a temporary copy, checks it against production (schema, every
audit event, intact audit chains), deletes it and prints the timings (ADR-033).

Atlas costs about $3.25 a day running. `deploy/pause.sh` scales every service to zero,
stops Postgres and mutes the alarms, which brings that to about $1.35. `deploy/resume.sh`
brings it back in about 15 minutes and runs the smoke test. Deploy to AWS refuses to run
while Atlas is paused (ADR-034).

`deploy/set-gemini-key.sh` reads the Gemini key without echo, checks it with Google, stores it,
and restarts the API and worker. The first person signs up in the web app, like everyone
after; a deployment needs SMTP settings for that, because new accounts confirm their email
first (ADR-038).

Google sign-in and Drive stay off on AWS until `deploy/set-google-oauth.sh` has stored the
Google client and made the connector key; then set `"google": true` in `infra/cdk.json` and
deploy (ADR-045).

Email goes through Amazon SES from the domain in `infra/cdk.json` (`mailDomain`, `mailFrom`).
The `AtlasMail` stack is deployed once, before the app; add its DKIM records to your DNS
and request SES production access (ADR-047).

`node deploy/launch-check.mjs <base>` walks the whole journey on a running stack: sign up,
confirm the email in Mailpit, upload a note, ask about it, and check the answer cites it
(ADR-046). It writes data and uses Gemini, so run it locally, in Compose or on staging, not
against production.

## Scripts (run from the repo root with `pnpm --filter @atlas/api <script>`)

| Script | What it does |
|---|---|
| `dev` / `dev:worker` | API / background worker with hot reload (`pnpm dev` at the root runs both) |
| `start` / `start:worker` | run the built API / worker |
| `lint` / `typecheck` / `build` | static checks (typecheck includes test files) |
| `test` | unit tests, no services needed |
| `test:integration` | tests against real Postgres, Redis and MinIO (needs the Quick start steps above) |
| `db:generate` | generate a SQL migration from schema changes |
| `db:migrate` | apply migrations |
| `db:seed` | upsert permissions |
| `storage:init` | create the document bucket |
| `eval` | measure search and answer quality with Gemini (`--answers` to include chat; see ADR-015) |

## Repository layout

```
apps/web/src           Next.js app: chat and agents; proxies /api/v1 to the API (ADR-016, ADR-019)
  app/                 layout and page
  components/          chat, sign-in, answer with citations, source panel
  lib/                 API client, stream reader, answer splitter (unit tested)
apps/api/src
  config.ts            Zod-validated environment, fails fast at boot
  app.ts, server.ts    Express wiring, graceful shutdown
  worker.ts            second process: document processing
  http/middleware/     requestId, httpLogger, validate, rateLimit, requireAuth, requireMembership, requireWorkspace, notFound, errorHandler
  http/routes/         health, auth, organizations, members, invitations, workspaces, documents, search, chat, agents, audit
  auth/                passwords, tokens, sessions, auth service, rate limit policy
  organizations/       organizations, membership lookup, member management, invitations
  workspaces/          workspaces and the rule for who can see them
  documents/           upload, file type checks, download, delete
  search/              hybrid search: vectors, full text, rank fusion
  chat/                conversations, prompt with numbered sources, answering, citations
  agents/              saved agents, tools, the tool-calling loop, approvals, run traces, triggers
  audit/               audit events: written with each change, hash chain, verify, read
  ai/                  embedding, chat and agent model interfaces, Gemini clients
  eval/                labelled questions, metrics, evaluation runner (not in CI)
  ingestion/           text extraction, chunking, retries, sweep for lost jobs
  db/                  Drizzle schema, seed, per-org role provisioning
  infra/               Postgres pool, Redis client, rate limiter, file storage (S3), document queue
  types/errors.ts      AppError hierarchy (standard error codes)
apps/api/drizzle/      generated SQL migrations (committed)
apps/*/Dockerfile      production images (ADR-024)
compose.production.yml the production stack; deploy/ holds its Caddyfile and smoke test
docs/adr/              architecture decision records
docs/architecture/     Mermaid diagrams (implemented vs planned)
```

## Documentation

Product:

- [First release: answers you can prove](docs/product/first-release.md)
- [Launch checklist for the first pilot teams](docs/product/launch-checklist.md)

Decisions and the reasoning behind them:

- [ADR-001 Data access with Drizzle](docs/adr/001-data-access-drizzle.md)
- [ADR-002 Identity schema and RBAC](docs/adr/002-identity-schema-and-rbac.md)
- [ADR-003 Config and error handling](docs/adr/003-config-and-error-handling.md)
- [ADR-004 Observability and request pipeline](docs/adr/004-observability-and-request-pipeline.md)
- [ADR-005 Testing strategy and CI](docs/adr/005-testing-strategy-and-ci.md)
- [ADR-006 Authentication](docs/adr/006-authentication.md)
- [ADR-007 Organizations and access control](docs/adr/007-organizations.md)
- [ADR-008 Invitations](docs/adr/008-invitations.md)
- [ADR-009 Workspaces](docs/adr/009-workspaces.md)
- [ADR-010 Document upload and storage](docs/adr/010-document-upload.md)
- [ADR-011 Document processing](docs/adr/011-document-processing.md)
- [ADR-012 Embeddings](docs/adr/012-embeddings.md)
- [ADR-013 Hybrid search](docs/adr/013-search.md)
- [ADR-014 AI chat with citations](docs/adr/014-chat.md)
- [ADR-015 Retrieval and answer evaluation](docs/adr/015-evaluation.md)
- [ADR-016 Chat web app](docs/adr/016-web-chat.md)
- [ADR-017 Agents with a hand-written tool loop](docs/adr/017-agents.md)
- [ADR-018 Approval before an agent changes anything](docs/adr/018-agent-approvals.md)
- [ADR-019 Agents in the web app](docs/adr/019-web-agents.md)
- [ADR-020 Agents that run on new documents](docs/adr/020-agent-triggers.md)
- [ADR-021 Closing agent runs nobody will finish](docs/adr/021-agent-run-sweep.md)
- [ADR-022 Documents in the web app](docs/adr/022-web-documents.md)
- [ADR-023 Traces and metrics with OpenTelemetry](docs/adr/023-observability.md)
- [ADR-024 Production images](docs/adr/024-production-images.md)
- [ADR-025 Audit log](docs/adr/025-audit-log.md)
- [ADR-026 Publishing images](docs/adr/026-publishing-images.md)
- [ADR-027 Workspace settings](docs/adr/027-workspace-settings.md)
- [ADR-028 Deploying to AWS](docs/adr/028-aws-deployment.md)
- [ADR-029 Deploying from GitHub Actions with OIDC](docs/adr/029-ci-deploy-oidc.md)
- [ADR-030 Alarms, a dashboard and autoscaling](docs/adr/030-alarms-and-autoscaling.md)
- [ADR-031 Scaling the worker on its queue](docs/adr/031-worker-queue-scaling.md)
- [ADR-032 Least-privilege deploys](docs/adr/032-least-privilege-deploys.md)
- [ADR-033 Backups and a restore drill](docs/adr/033-backups-and-restore-drill.md)
- [ADR-034 Pausing Atlas when nobody uses it](docs/adr/034-pause-and-resume.md)
- [ADR-035 AWS shut down while the product is built](docs/adr/035-aws-shut-down-during-development.md)
- [ADR-036 Email: a transactional outbox](docs/adr/036-email-outbox.md)
- [ADR-037 Joining from the web app](docs/adr/037-web-onboarding.md)
- [ADR-038 Confirming email, and resetting a password](docs/adr/038-verify-and-reset.md)
- [ADR-039 Sign in with Google](docs/adr/039-google-sign-in.md)
- [ADR-040 Opening a source at the passage](docs/adr/040-source-viewer.md)
- [ADR-041 Grounded answers, or "not found"](docs/adr/041-grounded-answers.md)
- [ADR-042 Feedback on answers, and a quality page](docs/adr/042-answer-feedback.md)
- [ADR-043 Google Drive folders, synced into a workspace](docs/adr/043-google-drive.md)
- [ADR-044 CI pulls Docker Hub images through Google's mirror](docs/adr/044-docker-hub-mirror.md)
- [ADR-045 Google sign-in and Drive on AWS](docs/adr/045-google-on-aws.md)
- [ADR-046 A launch check, from sign-up to a cited answer](docs/adr/046-launch-check.md)
- [ADR-047 Production email through Amazon SES](docs/adr/047-email-through-ses.md)
- [ADR-048 Reading scanned PDFs](docs/adr/048-scanned-pdfs.md)
- [ADR-049 Deleting an organization](docs/adr/049-delete-an-organization.md)
- [ADR-050 A privacy notice and terms, written from the system](docs/adr/050-privacy-notice-and-terms.md)
- [ADR-051 Deleting your own account](docs/adr/051-delete-your-account.md)
- [ADR-052 Handing an organization to someone else](docs/adr/052-transfer-ownership.md)
- [ADR-053 Downloading a copy of your data](docs/adr/053-export-your-data.md)
- [ADR-054 Bounces and complaints](docs/adr/054-email-bounces-and-complaints.md)
- [ADR-055 Images as sources](docs/adr/055-images-as-sources.md)
- [ADR-056 Search when Gemini is slow](docs/adr/056-search-when-gemini-is-slow.md)
- [ADR-057 Dates from documents](docs/adr/057-dates-from-documents.md)
- [ADR-058 Dates into Google Calendar](docs/adr/058-dates-into-google-calendar.md)
- [ADR-059 Ending Google access](docs/adr/059-ending-google-access.md)
- [ADR-060 Slides as sources](docs/adr/060-slides-as-sources.md)
- [ADR-061 Spreadsheets as sources](docs/adr/061-spreadsheets-as-sources.md)
- [ADR-062 Totals from a whole spreadsheet](docs/adr/062-spreadsheet-totals.md)
- [ADR-063 Finding one row of a table](docs/adr/063-finding-one-row-of-a-table.md)
- [ADR-064 Reading documents again](docs/adr/064-reading-documents-again.md)
- [ADR-065 Tables in PDFs](docs/adr/065-tables-in-pdfs.md)
- [ADR-066 One way to connect a Google account](docs/adr/066-one-google-connection-flow.md)
- [ADR-067 No values from addresses in logs or traces](docs/adr/067-no-values-from-addresses-in-logs.md)
- [ADR-068 Names in questions](docs/adr/068-names-in-questions.md)
- [ADR-069 Topic words beside meaning](docs/adr/069-topic-words-beside-meaning.md)
- [ADR-070 Every passage that answers](docs/adr/070-every-passage-that-answers.md)
- [ADR-071 A second judge for the labels](docs/adr/071-a-second-judge-for-the-labels.md)
- [ADR-072 An address for every screen](docs/adr/072-an-address-for-every-screen.md)
- [ADR-073 Opening a document from its list](docs/adr/073-opening-a-document-from-its-list.md)
- [ADR-074 Documents as a grid](docs/adr/074-documents-as-a-grid.md)
- [Architecture diagrams](docs/architecture/)

## API conventions

Every response uses one envelope. Errors:

```json
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "Request validation failed", "details": [] } }
```

Every response carries an `X-Request-Id` header that also appears on every log line for that request.

## CI

Three parallel jobs on every push and PR to `main` and `develop`: quality (lint, typecheck, build), unit tests, and integration tests with Postgres, Redis and MinIO service containers, including a migration drift check.
