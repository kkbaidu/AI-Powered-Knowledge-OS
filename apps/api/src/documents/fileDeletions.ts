import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { fileDeletions } from "../db/schema/index.js";
import type { FileStorage } from "../infra/storage.js";

const BATCH = 100;
// While one worker removes a file, others leave it alone. A worker that dies mid-batch
// lets its claim run out, and the file is tried again.
const CLAIM_MS = 5 * 60_000;
// Storage that keeps failing is retried less often, but never given up on: a file of a
// deleted organization must go eventually. After a few failures it's logged as an error.
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000];
export const ALERT_AFTER_ATTEMPTS = 5;

export interface RemovalResult {
  removed: number;
  failed: number;
  // Files that have failed ALERT_AFTER_ATTEMPTS times or more: someone should look.
  stuck: number;
}

// Removes files that file_deletions holds and whose time has come (ADR-049). Storage's
// delete succeeds for a file already gone, so removing twice is harmless.
export async function removeDeletedFiles(db: Database, storage: FileStorage, now = new Date()): Promise<RemovalResult> {
  const claimUntil = new Date(now.getTime() + CLAIM_MS);
  const { rows } = await db.execute<{ storage_key: string; attempts: number }>(sql`
    UPDATE ${fileDeletions}
    SET next_attempt_at = ${claimUntil.toISOString()}, attempts = attempts + 1
    WHERE storage_key IN (
      SELECT storage_key FROM ${fileDeletions}
      WHERE next_attempt_at <= ${now.toISOString()}
      ORDER BY next_attempt_at
      LIMIT ${BATCH}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING storage_key, attempts`);

  const result: RemovalResult = { removed: 0, failed: 0, stuck: 0 };
  for (const { storage_key: key, attempts } of rows) {
    try {
      await storage.delete(key);
      await db.execute(sql`DELETE FROM ${fileDeletions} WHERE storage_key = ${key}`);
      result.removed++;
    } catch (err) {
      const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length) - 1]!;
      const message = (err as Error).message.slice(0, 500);
      await db.execute(sql`
        UPDATE ${fileDeletions}
        SET next_attempt_at = ${new Date(now.getTime() + wait).toISOString()}, last_error = ${message}
        WHERE storage_key = ${key}`);
      result.failed++;
      if (attempts >= ALERT_AFTER_ATTEMPTS) result.stuck++;
    }
  }
  return result;
}
