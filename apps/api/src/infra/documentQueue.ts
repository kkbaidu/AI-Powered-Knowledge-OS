import { Queue } from "bullmq";
import type { Config } from "../config.js";
import { redisConnection } from "./redis.js";
import { logger } from "../logger.js";
import { traceCarrier, type TraceCarrier } from "../telemetry/index.js";

export const DOCUMENT_QUEUE = "document-processing";

// What the app depends on. BullMQ is production; tests use an in-memory one.
export interface DocumentQueue {
  // Adding a document that is already queued, running or waiting to retry does nothing.
  add(documentId: string): Promise<void>;
}

// What the worker needs besides add: a name and counts for the queue-length metric, and close.
export interface QueueHandle {
  name: string;
  counts(): Promise<Record<string, number>>;
  /** When the job that has waited longest was added (ms since epoch), or null if none waits. */
  oldestWaitingAt(): Promise<number | null>;
  close(): Promise<void>;
}

export interface DocumentJob {
  documentId: string;
  trace?: TraceCarrier; // who added it, so the job continues that trace (ADR-023)
}

export function createDocumentQueue(cfg: Config["redis"], name = DOCUMENT_QUEUE) {
  const queue = new Queue<DocumentJob>(name, {
    connection: redisConnection(cfg),
    defaultJobOptions: {
      // How often to try is decided by the database's attempt count, which survives worker
      // crashes and a lost Redis (see processDocument). This only has to be higher.
      attempts: 100,
      backoff: { type: "custom" },
      // Finished jobs are removed, so the same id can be added again. The documents table
      // is the record of what happened.
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
  // Without a listener, a lost Redis connection would crash the process.
  queue.on("error", (err) => logger.error({ err }, "Document queue error"));

  return {
    async add(documentId: string): Promise<void> {
      await queue.add("process", { documentId, trace: traceCarrier() }, { jobId: documentId });
    },
    name,
    counts: () => queue.getJobCounts("waiting", "active", "delayed", "failed"),
    // Oldest first, one job. Its timestamp is when it was added.
    oldestWaitingAt: async () => (await queue.getJobs(["waiting"], 0, 0, true))[0]?.timestamp ?? null,
    close: () => queue.close(),
  } satisfies DocumentQueue & QueueHandle;
}
