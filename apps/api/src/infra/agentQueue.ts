import { Queue } from "bullmq";
import type { Config } from "../config.js";
import { redisConnection } from "./redis.js";
import { logger } from "../logger.js";
import { traceCarrier, type TraceCarrier } from "../telemetry/index.js";
import type { QueueHandle } from "./documentQueue.js";

export const AGENT_QUEUE = "agent-runs";

// Runs that triggers started (ADR-020). The agent_runs row is the record; a job only says
// "run this one now".
export interface AgentQueue {
  // Adding a run that is already queued does nothing.
  add(runId: string): Promise<void>;
}

export interface AgentJob {
  runId: string;
  trace?: TraceCarrier; // who added it, so the job continues that trace (ADR-023)
}

export function createAgentQueue(cfg: Config["redis"], name = AGENT_QUEUE) {
  const queue = new Queue<AgentJob>(name, {
    connection: redisConnection(cfg),
    defaultJobOptions: {
      // Never retried by the queue: a run that got halfway has already called tools, and a
      // second go would repeat them. It ends as failed, with its trace, instead.
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
  queue.on("error", (err) => logger.error({ err }, "Agent queue error"));
  return {
    async add(runId: string): Promise<void> {
      await queue.add("run", { runId, trace: traceCarrier() }, { jobId: runId });
    },
    name,
    counts: () => queue.getJobCounts("waiting", "active", "delayed", "failed"),
    // Oldest first, one job. Its timestamp is when it was added.
    oldestWaitingAt: async () => (await queue.getJobs(["waiting"], 0, 0, true))[0]?.timestamp ?? null,
    close: () => queue.close(),
  } satisfies AgentQueue & QueueHandle;
}
