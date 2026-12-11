import type { Database } from "../db/client.js";
import type { DocumentQueue } from "../infra/documentQueue.js";
import { findQueuedRuns } from "../agents/triggers.repository.js";
import type { AgentQueue } from "../infra/agentQueue.js";
import { findUnfinished } from "./ingestion.repository.js";

const STALE_AFTER_MS = 5 * 60_000;
const BATCH = 500;
const QUEUED_STALE_AFTER_MS = 60_000; // a queued run normally starts within seconds

// Postgres and Redis cannot share a transaction, so a document can be saved without its job
// (Redis was down, or the API crashed in between) or lose it later. The document's status
// is the truth: anything unfinished for a while is queued again. That is harmless when its
// job still exists, because the queue ignores an id it already has.
export async function sweepUnfinished(db: Database, queue: DocumentQueue, now = Date.now()): Promise<number> {
  const ids = await findUnfinished(db, new Date(now - STALE_AFTER_MS), BATCH);
  for (const id of ids) await queue.add(id);
  return ids.length;
}

// The same for runs that triggers queued: saved with the document, but the queue may have
// missed them (see queueTriggeredRuns).
export async function sweepQueuedRuns(db: Database, queue: AgentQueue, now = Date.now()): Promise<number> {
  const ids = await findQueuedRuns(db, new Date(now - QUEUED_STALE_AFTER_MS), BATCH);
  for (const id of ids) await queue.add(id);
  return ids.length;
}
