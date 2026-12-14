import { Worker } from "bullmq";
import type { Config } from "../config.js";
import { redisConnection } from "../infra/redis.js";
import { DOCUMENT_QUEUE, type DocumentJob } from "../infra/documentQueue.js";
import { logger } from "../logger.js";
import { continueTrace } from "../telemetry/index.js";
import { processDocument, RETRY_DELAYS_MS, type IngestionDeps } from "./processDocument.js";

export function createDocumentWorker(
  cfg: Config["redis"],
  deps: IngestionDeps,
  { name = DOCUMENT_QUEUE, retryDelaysMs = RETRY_DELAYS_MS } = {},
): Worker<DocumentJob> {
  const worker = new Worker<DocumentJob>(
    name,
    (job) =>
      continueTrace(job.data.trace, `process ${name}`, { "messaging.system": "bullmq", "messaging.destination.name": name, "atlas.document.id": job.data.documentId, "messaging.message.id": job.id ?? "" }, () =>
        processDocument(deps, job.data.documentId),
      ),
    {
    connection: redisConnection(cfg),
    concurrency: 2, // each job can hold a 20 MB file and a parser process
    settings: {
      backoffStrategy: (attemptsMade) => retryDelaysMs[attemptsMade - 1] ?? retryDelaysMs.at(-1)!,
    },
    },
  );
  worker.on("error", (err) => logger.error({ err }, "Document worker error"));
  worker.on("failed", (job, err) => logger.warn({ err, documentId: job?.data.documentId }, "Document attempt failed"));
  return worker;
}
