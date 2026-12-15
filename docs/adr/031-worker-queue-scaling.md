# ADR-031: Scaling the worker on its queue

Status: Accepted · Date: 2026-12-15

## Context
ADR-030 scaled the API and web on CPU, but left the worker at one task. The worker spends most of its time waiting on Gemini, so a long queue can sit behind a worker at 5% CPU. Nothing alarmed on that either: a live worker with work piling up looked healthy.

There is a second problem. Once a service scales in, ECS picks which task to stop. A document that's cut off is retried (ADR-011), but an agent run is never retried, because it may already have called tools (ADR-020). Scaling the worker in could therefore silently fail agent runs.

## What it does
- **The backlog as CloudWatch metrics.** Once a minute the worker publishes to the `Atlas` namespace (`apps/api/src/infra/queueMetrics.ts`):
  - `JobsWaiting`: jobs waiting in each queue, and in all of them (`Queue=all`).
  - `OldestJobAgeSeconds`: how long the oldest waiting job has waited.
  - Publishing is on only with `CLOUDWATCH_METRICS=true`, which only the worker's task sets.
- **Step scaling with exact task counts.** The scaler reads `JobsWaiting{Queue=all}` and sets the worker's task count from it:

| Jobs waiting | Worker tasks |
|---|---|
| under 5 | 1 |
| 5 to 19 | 2 |
| 20 or more | 3 |

  A band has to hold for 2 minutes in a row before the count changes, and there's a 2-minute cooldown after each change.
- **Scale-in protection while busy** (`apps/api/src/infra/taskProtection.ts`). When a job starts, the worker asks the ECS agent (`$ECS_AGENT_URI/task-protection/v1/state`) to protect its own task for 30 minutes. Each new job renews that. When the task has no job left running, it clears the protection. So scale-in only ever removes idle tasks.
- **An alarm, `atlas-queue-stuck`.** It fires when the oldest waiting job has waited more than 15 minutes, for 10 minutes. It's the tenth alarm on the topic. The dashboard gains a queue graph and a worker task count.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Scaling signal | Jobs waiting | Worker CPU | The work is I/O-bound (Gemini). CPU stays low while the queue grows. |
| Kind of policy | Step scaling, exact capacity per band | Target tracking on backlog per task | AWS's textbook answer for queues is target tracking on backlog per task. CDK's target tracking takes a single metric, not metric math (backlog ÷ running tasks), so it would need a raw CloudFormation override. With a 1-to-3 range, three bands say the same thing more plainly and can be read straight from the template. |
| What counts as backlog | Waiting only | Waiting + active + delayed | Active jobs already have a worker. Delayed jobs are retries in their backoff, and more workers wouldn't run them sooner. |
| How metrics leave the process | `PutMetricData` with the SDK | Embedded Metric Format in the logs | Both work. EMF from ECS needs the log driver to send a special header (`awslogs-format: json/emf`), which CDK doesn't expose. The SDK call is explicit and testable, and the permission for it is one IAM statement. |
| IAM scope | `PutMetricData` on `*`, with condition `cloudwatch:namespace = Atlas` | No condition | `PutMetricData` has no resource ARN to scope to. The namespace condition is the only way to fence it. |
| Several tasks publishing | Each publishes the same number, and scaling reads `Maximum` | One elected publisher | No coordination needed, and the value doesn't change with the task count. |
| An empty queue | Age 0 | No data | The stuck-queue alarm then doesn't depend on how missing data is treated. |
| Protecting busy tasks | ECS task scale-in protection, set by the task itself | Long `stopTimeout` | ECS caps `stopTimeout` at 120 s, which is shorter than an agent run. Protection stops the task from being chosen in the first place. It expires on its own, so a hung job can't block deploys forever: deployments also wait for protected tasks. |
| Who publishes | The worker | The API, or a scheduled Lambda | The worker already has both queues open, and at least one worker task always runs (`atlas-worker-down` covers the case where none does). |

## Cost
- 6 custom metrics (2 names × 3 queue values) at $0.30 each: about $1.80 a month.
- `PutMetricData`: one call a minute per worker task, about 44,000 a month for one task, well inside the free million.
- 3 more alarms (the stuck-queue alarm and the two scaling alarms): about $0.30 a month.
- Extra worker tasks run on Spot, about $6 a month each if they ran the whole month. They run only while there's a backlog.

## Rollout
The infrastructure and the code ship together, but the code only reaches AWS in a new image. Deployed with the current image tag, the worker has no publisher, so the backlog metric is missing. The scaling alarms then sit in INSUFFICIENT_DATA and the worker stays at one task. Once `publish.yml` has built this commit, the next deploy with its `sha-…` tag starts the metrics.

## Known limitations
- Spot interruptions ignore task protection: AWS takes the capacity back with two minutes' notice. An agent run caught by one still ends as interrupted.
- Protection is per task, not per job. A task with one long agent run can't be scaled in, even if its other slots are idle.
- A job that runs longer than 30 minutes without another job starting loses protection.
- One-minute metrics plus two minutes in a band means scaling reacts in about 3 to 4 minutes. That's fine for document processing, too slow for request traffic.
- The oldest job's age counts from when it was first added. A document on its last retry (after a 10-minute backoff) starts out looking 10 minutes old.

## Interview notes
- *Why scale a worker on its queue, not its CPU?* Capacity follows the work you owe, not how hard you're working right now. An I/O-bound worker can be idle on CPU with a thousand jobs waiting.
- *What's the standard queue-scaling formula?* Acceptable backlog per task = acceptable latency ÷ time per job. Scale so that backlog ÷ tasks stays at or under that number. The bands here are that formula worked out by hand for 1 to 3 tasks.
- *How do you stop scale-in from killing work?* Make work safe to interrupt (idempotent, retried), or keep busy instances from being chosen: ECS task scale-in protection, or EC2 Auto Scaling instance protection or lifecycle hooks. Atlas needs both: documents retry, and agent runs can't.
- *Why not publish from the API?* The API scales on traffic, not on the queue. A metric whose number of publishers changes with load is harder to read. The worker always has at least one task.
- *Why let every worker publish?* Leader election for a metric is more machinery than the problem needs. Identical values plus the `Maximum` statistic make duplicates harmless.
