# ADR-035: AWS shut down while the product is built

Status: Accepted · Date: 2026-12-16

## Context
Atlas ran in AWS around the clock, at about $3.25 a day, with one user: its developer. Pausing (ADR-034) still left about $1.35 a day, because the load balancer and Valkey can't be stopped. The account's budget is $15 a month.

The next stage is product work, for small teams that need answers they can trust. That happens locally, with `docker compose` (Postgres with pgvector, Valkey, MinIO). Production adds nothing to it until there are other users.

## What was done
On 2026-12-16, with the owner's approval:

1. **A manual snapshot of Postgres,** `atlas-before-shutdown-20261216`. Kept until deleted by hand.
2. **`AtlasApp` deleted:** CloudFront, the load balancer, the Fargate services, the release function, alarms, dashboard and autoscaling.
3. **`AtlasData` deleted:** its termination protection and the database's deletion protection were turned off first. Deleting it took CloudFormation's own final snapshot of Postgres, and removed the VPC, Valkey and the generated secrets.

How it went:
- **`AtlasApp` needed a second attempt.** CloudFormation tried to detach the cluster's Fargate capacity providers while the services were still draining, and ECS refused ("in use"). AtlasApp ended in `DELETE_FAILED` with only the empty cluster left. Deleting it again, a minute later, succeeded.
- **`AtlasData` deleted cleanly** in about 5 minutes.
- **The generated secrets went immediately.** CloudFormation deletes a secret without the usual recovery window, so nothing blocks a later deploy from creating secrets with the same names.

Afterwards no database, cache, load balancer, CloudFront distribution, ECS cluster, public address or alarm remained. Only `AtlasCi` and `CDKToolkit` are left as stacks.

**Kept,** costing well under $1 a month together:
- **Both Postgres snapshots.** They hold all production data: 1 organization, 3 users, 1 document and its chats.
- **Postgres's automated backups.** Kept until they expire, 7 days after deletion (ADR-033).
- **The documents bucket,** retained by design: 1 file, 28 KB.
- **The Gemini key secret,** created by hand, outside any stack.
- **The services' log groups,** retained by CDK's default: a few kilobytes.
- **`AtlasCi`,** GitHub's deploy role. It's free.
- **CDK's bootstrap,** with the scoped execution policy and permissions boundary (ADR-032).
- **The GitHub `production` environment and its variable.**

All the infrastructure code stays and is still tested in CI. Nothing about the design changes: going live is a deploy, not a rebuild.

## Going live again
1. **Deploy.** Run **Deploy to AWS** with a current image tag. It creates both stacks from scratch, which takes about 20 minutes, mostly CloudFront and RDS. The database starts empty, and the release step migrates and seeds it.
2. **The old data, if wanted.** Restore `atlas-before-shutdown-20261216` into a new instance, the same way the restore drill does (ADR-033), and copy across what's needed. The new stack doesn't restore from it by itself: its database is defined as a new instance, not a snapshot restore.
3. **Alarm emails.** The `atlas-alarms` topic is new, so subscribe your email again and confirm it (ADR-030).
4. **The old documents bucket** isn't reused: the new stack creates its own. Copy its one file across, or delete it.

Once there are real users, `deploy/pause.sh` and `deploy/resume.sh` cover quiet periods without deleting anything.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| How far to go | Delete both stacks | Pause (ADR-034), or delete only `AtlasApp` | Pausing leaves about $40 a month. Keeping `AtlasData` leaves Valkey and a database that restarts weekly, about $15–25. During development the deployment does nothing that `docker compose` doesn't, so it should cost nearly nothing. |
| Keep the data | Two snapshots | Export with `pg_dump`, or nothing | A snapshot is one call, restores the exact instance, and costs pennies for a database this size. The data is a demo, but keeping it is cheap and losing it isn't reversible. |
| Keep CI and the bootstrap | Yes | Remove everything | They cost nothing, and they're the slow, careful part to rebuild: OIDC trust, the least-privilege policy, the boundary. |

## Interview notes
- *Why shut down infrastructure you spent weeks building?* Because what's valuable is the code and the decisions, which stay, not the running instances. A deploy recreates them. Paying $95 a month for an environment with one user is waste, and knowing when to turn things off is part of running them.
- *What makes it safe to delete a database stack?* Three layers that each had to be removed on purpose: stack termination protection, instance deletion protection, and a snapshot removal policy that takes a final snapshot anyway. Plus a manual snapshot taken first, which no stack owns.
- *Why did deleting the app stack fail the first time?* Ordering. Services take time to drain their tasks, and the capacity provider association can't be removed while anything still uses it. CloudFormation doesn't wait for that. The fix is to retry once the cluster is empty. A teardown script would scale the services to zero first, as `pause.sh` does.
