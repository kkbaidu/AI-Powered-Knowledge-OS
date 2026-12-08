import type { Database } from "../db/client.js";
import type { DocumentQueue } from "../infra/documentQueue.js";
import { findUnfinished } from "./ingestion.repository.js";

const STALE_AFTER_MS = 5 * 60_000;
const BATCH = 500;

// Postgres and Redis cannot share a transaction, so a document can be saved without its job
// (Redis was down, or the API crashed in between) or lose it later. The document's status
// is the truth: anything unfinished for a while is queued again. That is harmless when its
// job still exists, because the queue ignores an id it already has.
export async function sweepUnfinished(db: Database, queue: DocumentQueue, now = Date.now()): Promise<number> {
  const ids = await findUnfinished(db, new Date(now - STALE_AFTER_MS), BATCH);
  for (const id of ids) await queue.add(id);
  return ids.length;
}
