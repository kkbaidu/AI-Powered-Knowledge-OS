# ADR-034: Pausing Atlas when nobody uses it

Status: Accepted · Date: 2026-12-16

## Context
Atlas is a demo. It's used for minutes at a time, but it ran around the clock. Cost Explorer, for a typical day in December 2026:

| Item | Per day |
|---|---|
| Fargate (API, web; worker on Spot) | $1.18 |
| Public IPv4 addresses (one per task, two for the load balancer) | $0.60 |
| Load balancer | $0.57 |
| Postgres (`db.t4g.micro` and storage) | $0.46 |
| Valkey (`cache.t4g.micro`) | $0.38 |
| Secrets | $0.06 |
| **Total** | **about $3.25, or $95 a month** |

The account's own budget is $15 a month, with email alerts at 85% and 100% of actual spend and at 100% of forecast. At $3.25 a day it's spent in under five days.

## What it does
- **`deploy/pause.sh`**, run by an administrator:
  1. Writes the SSM parameter `/atlas/paused`: when, and each service's scaling limits (API 1–4, web 1–2, worker 1–3).
  2. Mutes the `atlas-*` alarms: their actions are disabled, so nobody gets emailed that the API is down when that's the point.
  3. Sets every service's scaling limits to 0–0, and its desired count to 0, then waits until no task is running.
  4. Stops Postgres. Run again while paused, it only stops Postgres again, because AWS restarts a stopped instance after 7 days.
- **`deploy/resume.sh`** does the reverse, in reverse order:
  1. Starts Postgres and waits for it.
  2. Restores each service's saved scaling limits and waits for the services to be stable.
  3. Waits up to 10 minutes for no alarm to be firing, then unmutes them all.
  4. Deletes `/atlas/paused`, then runs the read-only smoke test.
- **Deploy to AWS refuses to run while paused.** A new step reads `/atlas/paused` before anything changes. The deploy role gets `ssm:GetParameter` on that one parameter. If the parameter exists, the deploy stops and says to resume first. Only `ParameterNotFound` counts as "not paused": any other error, such as a missing permission, stops the deploy too, rather than being taken for "not paused".

Paused, Atlas still costs about **$1.35 a day**: the load balancer and its two addresses, Valkey, storage and secrets. Paused for a whole month, that's about $40, still above the $15 budget (see Known limitations).

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| How to stop the services | Scaling limits to 0–0 | Only setting the desired count to 0 | Autoscaling owns the desired count. With a minimum of 1 it puts the task straight back. |
| Where the pause lives | One SSM parameter that holds the saved limits | Tags, or limits hard-coded in the scripts | Resume restores exactly what was there, even after the limits change in CDK. The parameter is also the flag that deploys check, so one thing can't disagree with another. It's free. |
| A deploy while paused | Refuse, with a message | Resume automatically, or ignore it | A deploy would put the scaling limits back to CDK's values and start services against a stopped database. Their release task would fail, and so would the deploy. Resuming is a decision about money, so a person makes it. |
| Alarms | Disable their actions | Delete them, or let them fire | The alarms and their history stay. Disabling actions is reversible, and it's the documented way to silence planned work. |
| Valkey and the load balancer | Left running | Delete and recreate them on resume | Neither can be stopped. Deleting means a CloudFormation change on every pause, a new load balancer address and a new CloudFront origin. Resume would take a deploy on top of starting Postgres, which alone takes most of the 16 minutes measured below. Removing them belongs to a teardown, not a pause. |
| Who runs it | An administrator, from a laptop | A schedule, for example nightly from CI | A schedule needs the deploy role to change scaling, alarms and RDS: power it deliberately doesn't have (ADR-032). And a demo is used at unpredictable times. |

## First run, 2026-12-16
Against production, right after `AtlasCi` was deployed with the new read permission.

| Step | Result |
|---|---|
| `pause.sh` | 36s: flag set, 10 alarms muted, 3 services at 0 tasks, Postgres stopping |
| Site while paused | CloudFront answers 503 |
| `pause.sh` again | Only reports Postgres's state |
| Deploy role, simulated | May read `/atlas/paused`, nothing else in SSM |
| `resume.sh` | 16 minutes, started a minute after the pause: it first waited for Postgres to finish stopping, then started it. Services 1/1/1, all alarms OK and unmuted, flag removed, smoke test passed |

Resume is dominated by Postgres: stopping and starting an RDS instance each take several minutes. Plan on about a quarter of an hour before a demo.

The workflow's refusal can only be exercised once this is on `main`, because a dispatched workflow runs `main`'s copy.

## Known limitations
- **Still over budget if paused all month.** Getting under $15 means deleting the load balancer and Valkey between demos, a teardown. That's more involved: AtlasApp's outputs change, and CloudFront's origin needs a new address.
- **Postgres comes back after 7 days.** AWS restarts a stopped RDS instance after a week, for maintenance. Pausing again stops it, but nothing does that automatically.
- **Queued jobs wait.** Jobs in Valkey when Atlas pauses stay queued and run after the resume. Nothing is lost, but nothing runs in between either: an upload doesn't finish processing.
- **Nobody watches it while it's paused.** With the alarms muted, a problem with Valkey or the storage wouldn't be emailed until the resume.

## Interview notes
- *Why not just set desired count to 0?* Because autoscaling owns that number. As long as the minimum is 1, it puts the task back. You change the bounds, not the value.
- *How do you stop a pause and a deploy fighting?* One source of truth, checked by both: the parameter. The pause writes it first, before changing anything, so a deploy that starts partway through a pause still refuses.
- *Why does a failed check count as "paused"?* A guard that passes when it can't check isn't a guard. If the permission were missing, every check would error, and treating an error as "not paused" would quietly let deploys through.
- *What did the cost breakdown show?* Compute was only about a third. Public IPv4 addresses and the load balancer together cost as much as the containers. That's the price of having no NAT gateway, and the part a pause can only partly remove.
