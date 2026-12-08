import { buffer } from "node:stream/consumers";
import type { Database } from "../db/client.js";
import type { FileStorage } from "../infra/storage.js";
import { logger } from "../logger.js";
import { chunkBlocks } from "./chunk.js";
import { UnprocessableFileError } from "./extract.js";
import { failDocument, saveChunks, startAttempt } from "./ingestion.repository.js";
import { runExtraction } from "./runExtraction.js";

// Waits between attempts, for problems that pass, such as storage being down.
export const RETRY_DELAYS_MS = [10_000, 60_000, 600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

export interface IngestionDeps {
  db: Database;
  storage: FileStorage;
  extract?: typeof runExtraction; // tests replace it
}

// Turns an uploaded file into chunks. Safe to run twice for the same document: queues
// deliver at least once, never exactly once. Throws only when it should be tried again.
export async function processDocument(
  { db, storage, extract = runExtraction }: IngestionDeps,
  documentId: string,
): Promise<void> {
  const document = await startAttempt(db, documentId);
  if (!document) return;
  const attempt = document.processingAttempts;
  const log = logger.child({ documentId, attempt });

  // Only possible if the last allowed attempt never reported back, so this file may be
  // what crashes the worker. Give up instead of crashing it forever.
  if (attempt > MAX_ATTEMPTS) {
    log.error("Document processing abandoned: earlier attempts never finished");
    await failDocument(db, document, "processing_error");
    return;
  }

  try {
    const content = await buffer(await storage.get(document.storageKey));
    const chunks = chunkBlocks(await extract({ mimeType: document.mimeType, content }));
    const saved = await saveChunks(db, document, chunks);
    log.info({ chunks: chunks.length, saved }, "Document processed");
  } catch (err) {
    if (err instanceof UnprocessableFileError) {
      log.warn({ err }, "Document cannot be processed");
      await failDocument(db, document, err.reason);
      return;
    }
    if (attempt === MAX_ATTEMPTS) {
      log.error({ err }, "Document processing failed for good");
      await failDocument(db, document, "processing_error");
      return;
    }
    throw err;
  }
}
