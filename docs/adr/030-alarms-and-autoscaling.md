# ADR-030: Alarms, a dashboard and autoscaling on AWS

Status: Accepted · Date: 2026-12-15

## Context
After ADR-028 and ADR-029, Atlas runs on AWS and deploys from CI, but nothing tells anyone
when it breaks. A crashed worker, a full Valkey or a burst of 5xx errors would only be found
by a user. And each service runs exactly one task, however busy it is.

## What it does
- **An SNS topic, `atlas-alarms`.** Every alarm sends its "alarm" and its "OK" to this topic.
- **Nine CloudWatch alarms** (`infra/lib/monitoring.ts`). Each one answers one question: is a user affected, or about to be?

| Alarm | Fires when | Why it matters |
|---|---|---|
| `atlas-api-errors` | API targets return ≥ 5 responses with a 5xx status in 5 minutes | Users see errors |
| `atlas-load-balancer-errors` | The ALB itself returns ≥ 5 responses with a 5xx status in 5 minutes | No healthy target, or a task died mid-request |
| `atlas-api-slow` | The API's p95 time to first byte stays above 3 s for 15 minutes | The app feels broken before it is |
| `atlas-api-down`, `atlas-web-down` | No healthy target for 2 minutes | Nothing is serving |
| `atlas-worker-down` | No worker task has reported in 5 minutes | Documents are uploaded but never processed |
| `atlas-database-cpu` | Postgres CPU stays above 80% for 15 minutes | The t4g's burst credits are running out |
| `atlas-database-storage` | Postgres has less than 2 GiB free | Writes start failing |
| `atlas-cache-memory` | Valkey memory is above 80% | At 100%, noeviction refuses writes and no job can be queued |

- **A dashboard, `Atlas`.** It shows alarm status, requests and errors, latency, healthy tasks, CPU and memory for each service, and Postgres. This is the first page to open when an alarm email arrives.
- **Autoscaling on CPU:**

| Service | Min | Max | CPU target | Scale out | Scale in |
|---|---|---|---|---|---|
| API | 1 | 4 | 60% | 1 minute | 5 minutes |
| Web | 1 | 2 | 70% | 1 minute | 5 minutes |

- The worker stays at one task.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| What gets an alarm | User-visible symptoms, plus the two data limits | An alarm on every metric | An alarm that nobody acts on trains everyone to ignore the next one. The ApiErrors and LoadBalancerErrors alarms cover the "why" for most causes, and the dashboard covers the rest. |
| How a missing worker is detected | `SampleCount` of the service's CPU metric, with missing data treated as breaching | Container Insights `RunningTaskCount` | A running task reports CPU every minute, so silence means no task. Container Insights would add cost for one number. |
| Missing data elsewhere | `notBreaching` | `missing` | No requests means no traffic, not an outage. Only the "is it running" alarms treat silence as failure. |
| Email address | Subscribed by hand to a topic with a fixed name | In the CDK code or a context value | The address stays out of the repository. A CI deploy can't remove the subscription, because the subscription isn't in the template. |
| Scaling signal | CPU target tracking | Requests per target | The API's expensive work (embedding queries, assembling chat context) is CPU. Streamed answers keep requests open while doing little, which would distort a request-count signal. |
| Scaling the worker | Not scaled | CPU, or queue depth | The worker mostly waits on Gemini, so its CPU says little about the queue behind it. Scaling it properly needs a custom metric (BullMQ's waiting count), which is a later step. |
| `desiredCount` on scaled services | Omitted | `1` | With a value, every deploy resets the service to that count and undoes the scaling. When it's omitted, CloudFormation keeps the current count. |
| Where it lives | A construct inside `AtlasApp` | A separate monitoring stack | A third stack importing from `AtlasApp` would make the app's outputs exports that block changes (CDK's "deadly embrace"). The data alarms import two identifiers from `AtlasData`, which never change. |

## Cost
- 9 alarms, plus 4 created by the two target-tracking policies: about $1.30 a month at $0.10 each, or less within the free tier's 10 alarms.
- The dashboard is free: 3 are included.
- SNS email is free at this volume.
- Scaling itself costs only while it's scaled out. The ceiling is 3 extra API tasks (about $60 a month if they ran all month) and 1 extra web task (about $10).

## Setting it up (once)
After the first deploy, subscribe an email address to the topic:

```bash
aws sns subscribe --topic-arn "$(aws cloudformation describe-stacks --stack-name AtlasApp \
  --query "Stacks[0].Outputs[?OutputKey=='AlarmTopicArn'].OutputValue" --output text)" \
  --protocol email --notification-endpoint you@example.com
```

AWS then sends a confirmation email. Nothing is delivered until the link in it is clicked.

## Known limitations
- The worker is not scaled, and there is no alarm on queue depth. A stuck or slow queue with a live worker goes unnoticed until users complain.
- The alarms are about availability, not correctness. A wrong answer from the model is the evaluation suite's job (ADR-015).
- Alarms go to one email address. No on-call rotation and no escalation.
- Deleting `AtlasApp` also deletes the database and cache alarms.

## Interview notes
- *What makes a good alarm?* It fires on a symptom the user feels, it fires rarely, and when it fires someone has something to do. Causes go on the dashboard, not into email.
- *How do you notice something that has stopped?* By its silence. A metric that a healthy process always emits becomes a heartbeat: missing data is treated as breaching. This is the same idea as a dead man's switch.
- *Why scale out fast and in slowly?* An extra task costs cents. Removing one too early under a burst causes errors, and then the scaler adds it straight back (flapping).
- *Why not let a deploy set the task count?* CloudFormation owns the desired state, and the scaler owns the count. If both write the count, the last writer wins, and a Friday deploy quietly scales production down to one task.
- *Why not scale the worker on CPU?* A worker that mostly waits on an external API can have a long queue at 5% CPU. Scale on the backlog: jobs waiting divided by jobs per task per minute.
