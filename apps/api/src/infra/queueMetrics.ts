import { CloudWatchClient, PutMetricDataCommand, StandardUnit } from "@aws-sdk/client-cloudwatch";
import { logger } from "../logger.js";
import type { QueueHandle } from "./documentQueue.js";

// The queue backlog, published to CloudWatch so the worker can be scaled on it and an alarm
// can say "documents are waiting too long" (ADR-031). OpenTelemetry already exports the same
// counts (ADR-023), but nothing on AWS receives them yet, and autoscaling can only read
// CloudWatch.

export const METRIC_NAMESPACE = "Atlas";
/** The dimension value for the sum over every queue: what the worker is scaled on. */
export const ALL_QUEUES = "all";

export interface MetricDatum {
  name: "JobsWaiting" | "OldestJobAgeSeconds";
  queue: string;
  value: number;
}

export interface MetricSink {
  put(data: MetricDatum[]): Promise<void>;
}

/** Jobs waiting in each queue and in all of them, and how long the oldest has waited. */
export async function readBacklog(queues: QueueHandle[], now = Date.now()): Promise<MetricDatum[]> {
  const data: MetricDatum[] = [];
  let waiting = 0;
  let oldest: number | null = null;
  for (const q of queues) {
    const [counts, at] = await Promise.all([q.counts(), q.oldestWaitingAt()]);
    const n = counts.waiting ?? 0;
    waiting += n;
    if (at !== null) oldest = oldest === null ? at : Math.min(oldest, at);
    data.push({ name: "JobsWaiting", queue: q.name, value: n });
    data.push({ name: "OldestJobAgeSeconds", queue: q.name, value: ageSeconds(at, now) });
  }
  data.push({ name: "JobsWaiting", queue: ALL_QUEUES, value: waiting });
  data.push({ name: "OldestJobAgeSeconds", queue: ALL_QUEUES, value: ageSeconds(oldest, now) });
  return data;
}

// An empty queue has no oldest job: its age is 0, never "missing", so the alarm on it does
// not depend on how CloudWatch treats missing data.
function ageSeconds(at: number | null, now: number): number {
  return at === null ? 0 : Math.max(0, Math.round((now - at) / 1000));
}

export function createCloudWatchSink(region: string): MetricSink {
  // No keys: the SDK takes the ECS task role's credentials, like the S3 client.
  const client = new CloudWatchClient({
    region,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
  });
  return {
    async put(data) {
      await client.send(
        new PutMetricDataCommand({
          Namespace: METRIC_NAMESPACE,
          MetricData: data.map((d) => ({
            MetricName: d.name,
            Dimensions: [{ Name: "Queue", Value: d.queue }],
            Value: d.value,
            Unit: d.name === "JobsWaiting" ? StandardUnit.Count : StandardUnit.Seconds,
          })),
        }),
      );
    },
  };
}

/**
 * Publishes the backlog once a minute (CloudWatch's finest standard resolution). Every
 * worker task publishes the same numbers; the scaling reads the Maximum, so how many
 * tasks are running does not change the value. A failed reading is logged and skipped:
 * a metric must never take the worker down.
 */
export function publishQueueMetrics(queues: QueueHandle[], sink: MetricSink, everyMs = 60_000): () => void {
  const tick = async () => {
    try {
      await sink.put(await readBacklog(queues));
    } catch (err) {
      logger.warn({ err }, "Could not publish queue metrics; will try again");
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  void tick();
  return () => clearInterval(timer);
}
