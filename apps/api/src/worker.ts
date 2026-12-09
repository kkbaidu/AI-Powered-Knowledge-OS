import { config } from "./config.js";
import { createDb } from "./db/client.js";
import { createDocumentQueue } from "./infra/documentQueue.js";
import { createPostgresPool } from "./infra/postgres.js";
import { createS3Storage } from "./infra/storage.js";
import { createDocumentWorker } from "./ingestion/documentWorker.js";
import { sweepUnfinished } from "./ingestion/sweep.js";
import { logger } from "./logger.js";

const SWEEP_EVERY_MS = 60_000;

// The second process, next to the API (server.ts). Same code base, scaled on its own.
const pgPool = createPostgresPool(config.postgres);
const db = createDb(pgPool);
const queue = createDocumentQueue(config.redis);
const worker = createDocumentWorker(config.redis, { db, storage: createS3Storage(config.minio) });

async function sweep() {
  try {
    const count = await sweepUnfinished(db, queue);
    if (count > 0) logger.info({ count }, "Checked unfinished documents");
  } catch (err) {
    logger.error({ err }, "Sweep failed; will try again");
  }
}
const sweepTimer = setInterval(() => void sweep(), SWEEP_EVERY_MS);
void sweep();
logger.info("Atlas worker started");

async function shutdown(signal: string): Promise<void> {
  logger.info(`Received ${signal}, finishing current documents...`);
  clearInterval(sweepTimer);
  // Anything cut off here is picked up again by another worker.
  setTimeout(() => process.exit(1), 25_000).unref();
  await worker.close(); // takes no new jobs and waits for running ones
  await queue.close();
  await pgPool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
