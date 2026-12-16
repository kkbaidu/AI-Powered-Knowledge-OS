# ADR-033: Backups and a restore drill

Status: Accepted · Date: 2026-12-16

## Context
Atlas had backups, and nobody had ever restored one.

- **Postgres:** RDS kept 7 days of automated backups, so point-in-time recovery to any second in that week. But the default on instance deletion is to delete those backups too. Deleting the database would also have deleted the way back. `RemovalPolicy.SNAPSHOT` covers a stack deletion, but not deleting the instance by hand.
- **Documents:** the S3 bucket wasn't versioned. A deleted or overwritten file was gone, with nothing to restore.
- **Valkey:** holds queues and rate limits, rebuilt by use. One daily snapshot is enough; nothing changes here.

A backup that has never been restored is a hope, not a plan. What's needed is a repeatable drill that restores, proves the copy is whole, and measures how long it took.

## What it does
- **Postgres keeps its backups after deletion:** `deleteAutomatedBackups: false`. They stay until they expire.
- **The documents bucket is versioned.** A delete only adds a marker, and an overwrite keeps the old version. Old versions expire after 30 days, and leftover delete markers are cleaned up.
- **A restore drill, `deploy/restore-drill.sh`**, run by an administrator:
  1. Restores production as it was at its latest restorable second into a temporary instance. Same subnets, security group and parameter group (TLS-only); not public; no deletion protection.
  2. Runs the restore check as a one-off ECS task: the release task's image, settings and secrets, with `POSTGRES_HOST` pointed at the copy.
  3. Deletes the copy and its backups, whether the check passed or not, and prints how much data was at risk and how long each stage took.
- **The restore check, `apps/api/src/restore-check.ts`**, reads both databases and fails unless:
  - the copy has the same number of migrations, so the same schema;
  - every audit event that occurred before the restore point, less a minute, is in the copy;
  - every audit chain in the copy verifies end to end (ADR-025).

  It also prints row counts for the main tables on both sides, for a person to read.
- **New stack outputs:** `DatabaseIdentifier` (AtlasData), and `ReleaseTaskDefinition`, `TaskSubnets` and `TaskSecurityGroup` (AtlasApp), so the script finds everything without hard-coded names.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Backup mechanism | RDS automated backups and point-in-time recovery | AWS Backup plans | PITR is already on, free up to the database's size, and restores to any second. AWS Backup adds central policies, vault locks and cross-account copies. That's worth it with many resources or a compliance requirement, not for one instance. |
| What proves the copy is whole | Audit events compared exactly, plus chain verification | Row counts of every table | Every other table changes after the restore point, so counts can differ for good reasons. The audit log is append-only, so every event up to the point must be there, and its hash chains detect a copy that's damaged inside. It's the one table with a built-in integrity check. |
| The commit margin | Compare events at least one minute older than the point | Compare up to the point exactly | `occurred_at` is set before the transaction commits. An event stamped just before the point can commit just after it, and would be missing from the copy for no fault of the restore. |
| Where the check runs | A one-off task with the release task's definition | A bastion host, or opening the database to a laptop | The task already has the network path, the RDS certificate bundle and the secrets. Nothing new is opened, and no password leaves AWS. |
| The copy | A temporary instance, deleted by a trap on exit | Restore over production | Restoring in place destroys the evidence if it goes wrong. A side-by-side copy also lets you recover a single table, by copying from it, without rolling back everything else. |
| Document recovery | Versioning with 30 days of old versions | Cross-region replication, or AWS Backup for S3 | Versioning covers the likely cases: a bug that overwrites or deletes, or a mistaken delete. Replication guards against losing a region. That costs a second bucket and is out of scope for a demo. |

## First drill, 2026-12-16
Run by hand with `deploy/restore-drill.sh` against production, image `sha-3a828f1`. It passed.

| Measure | Result |
|---|---|
| Restore point | 10:17:10 UTC, the latest restorable second |
| Data at risk (drill start minus restore point) | 5m 25s |
| Until the copy was available | 19m 23s |
| Until the copy was verified | 20m 22s |
| Schema | 14 migrations, the same as production |
| Audit events before the point | 12 of 12 |
| Audit chains intact | 4 of 4 |
| Other tables | All counts equal to production (no writes after the point) |

Afterwards only the production instance remained, with no retained backups of the copy and no task still running.

What the numbers say:
- **RPO is about 5 minutes,** not "any second". RDS uploads transaction logs to S3 every 5 minutes, so the latest restorable time trails the present by up to that much. A failure now loses up to the last 5 minutes of writes.
- **About two thirds of the RTO was RDS taking its first backup of the copy.** The copy existed after about 3 minutes, then spent most of the rest in `backing-up` before RDS called it `available`. An instance in `backing-up` already accepts connections, so a real recovery could cut over well before `available`. The drill waits for `available` to measure the conservative case.
- **Allow about 20 minutes to get back to serving,** plus the time to point the app at the copy (see Known limitations).

## Known limitations
- **Same account and region.** The backups live in the production account. Someone with administrator access there, or the loss of `eu-north-1`, takes them too. The fix is cross-account copies, for example with AWS Backup and a vault lock.
- **The database and the files aren't restored to the same instant.** A file restored from a version and a database restored to a point can disagree. For example, a document row can point at a file that has since been deleted, or the other way round.
- **It only runs when someone runs it.** A scheduled drill, for example monthly from CI, would keep the evidence fresh. It would need restore permissions that the deploy role deliberately lacks.
- **Restored but not served.** The drill proves the data comes back. It doesn't rehearse pointing the app at the copy. That step is changing `POSTGRES_HOST` in the task definitions, or renaming instances, and deploying.

## Interview notes
- *What's the difference between RPO and RTO?* RPO, the recovery point objective, is how much data you can afford to lose: here, the gap between the last restorable second and the failure, usually under five minutes. RTO, the recovery time objective, is how long you can be down. The drill measures both, rather than quoting the documentation.
- *Why isn't "the restore completed" enough?* RDS reports success for an instance that starts. That says nothing about whether the right data is in it, or whether the app can read it. The check uses the app's own code, schema and TLS settings to read it, and the audit chain to detect damage.
- *Why would deleting the database delete its backups?* Automated backups belong to the instance by default. Deleting the instance deletes them, unless they're retained. Snapshots you take yourself, or the final snapshot, are separate.
- *Why version the bucket instead of backing it up?* An object store's usual losses are deletes and overwrites. Versioning makes both reversible at the moment they happen, with no copy job and no window in between.
