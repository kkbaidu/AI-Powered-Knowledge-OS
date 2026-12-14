import { Worker } from "bullmq";
import type { Config } from "../config.js";
import { redisConnection } from "../infra/redis.js";
import { AGENT_QUEUE, type AgentJob } from "../infra/agentQueue.js";
import { logger } from "../logger.js";
import { continueTrace } from "../telemetry/index.js";
import type { AgentDeps } from "./runAgent.js";
import { runQueued } from "./runQueued.js";

export function createAgentWorker(cfg: Config["redis"], deps: AgentDeps, { name = AGENT_QUEUE } = {}): Worker<AgentJob> {
  const shutdown = new AbortController();
  const run = (job: { id?: string; data: AgentJob }) =>
    continueTrace(job.data.trace, `process ${name}`, { "messaging.system": "bullmq", "messaging.destination.name": name, "atlas.agent.run.id": job.data.runId, "messaging.message.id": job.id ?? "" }, () =>
      runQueued(deps, job.data.runId, shutdown.signal).then(() => undefined),
    );
  const worker = new Worker<AgentJob>(name, run, {
    connection: redisConnection(cfg),
    // One at a time: a run makes several model calls, and many new documents at once
    // (a folder uploaded) should not all hit the model's rate limit together.
    concurrency: 1,
  });
  worker.on("error", (err) => logger.error({ err }, "Agent worker error"));
  worker.on("failed", (job, err) => logger.error({ err, runId: job?.data.runId }, "Agent run crashed"));
  // On shutdown, a run in progress is stopped and saved as interrupted rather than cut off.
  const close = worker.close.bind(worker);
  worker.close = async (force?: boolean) => {
    shutdown.abort();
    await close(force);
  };
  return worker;
}
