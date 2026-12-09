import { Queue } from "bullmq";
import type { Config } from "../config.js";
import { logger } from "../logger.js";

export const DOCUMENT_QUEUE = "document-processing";

// What the app depends on. BullMQ is production; tests use an in-memory one.
export interface DocumentQueue {
  // Adding a document that is already queued, running or waiting to retry does nothing.
  add(documentId: string): Promise<void>;
}

export interface DocumentJob {
  documentId: string;
}

export function createDocumentQueue(cfg: Config["redis"], name = DOCUMENT_QUEUE) {
  const queue = new Queue<DocumentJob>(name, {
    connection: { host: cfg.host, port: cfg.port },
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
      await queue.add("process", { documentId }, { jobId: documentId });
    },
    close: () => queue.close(),
  } satisfies DocumentQueue & { close(): Promise<void> };
}
