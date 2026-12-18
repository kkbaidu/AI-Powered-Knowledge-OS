import { buffer } from "node:stream/consumers";
import type { EmbeddingProvider } from "../ai/embeddings.js";
import type { ImageReader } from "../ai/geminiImages.js";
import type { PageReader } from "../ai/geminiPages.js";
import type { AgentQueue } from "../infra/agentQueue.js";
import type { Database } from "../db/client.js";
import type { FileStorage } from "../infra/storage.js";
import { logger } from "../logger.js";
import { chunkBlocks } from "./chunk.js";
import { UnprocessableFileError } from "./extract.js";
import { failDocument, failRereading, replaceChunks, saveChunks, startAttempt, startRereading } from "./ingestion.repository.js";
import { isImage, readImage } from "./readImage.js";
import { byPage, readScans } from "./readScans.js";
import { runExtraction } from "./runExtraction.js";
import { recordDocumentAttempt, withSpan } from "../telemetry/index.js";

// Waits between attempts, for problems that pass, such as storage being down.
export const RETRY_DELAYS_MS = [10_000, 60_000, 600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

export interface IngestionDeps {
  db: Database;
  storage: FileStorage;
  embedder: EmbeddingProvider;
  agentQueue?: AgentQueue; // for runs this document starts; without it, the sweep queues them
  pageReader?: PageReader; // reads scanned PDF pages; without it, only their text pages count
  imageReader?: ImageReader; // reads images (ADR-055); without it, an image can't be processed
  extract?: typeof runExtraction; // tests replace it
}

// Turns an uploaded file into searchable chunks: text, split, embedded. Safe to run twice for the same document: queues
// deliver at least once, never exactly once. Throws only when it should be tried again.
export async function processDocument(
  { db, storage, embedder, agentQueue, pageReader, imageReader, extract = runExtraction }: IngestionDeps,
  documentId: string,
): Promise<void> {
  // A new document, or one that is ready and was asked to be read again (ADR-064): the same
  // work, ending in a different way.
  const fresh = await startAttempt(db, documentId);
  const document = fresh ?? (await startRereading(db, documentId));
  if (!document) return;
  const attempt = fresh ? document.processingAttempts : document.reprocessAttempts;
  const fail = fresh ? failDocument : failRereading;
  const save = fresh ? saveChunks : replaceChunks;
  const log = logger.child({ documentId, attempt });

  // Only possible if the last allowed attempt never reported back, so this file may be
  // what crashes the worker. Give up instead of crashing it forever.
  if (attempt > MAX_ATTEMPTS) {
    log.error("Document processing abandoned: earlier attempts never finished");
    await fail(db, document, "processing_error");
    return;
  }

  const started = performance.now();
  const took = () => (performance.now() - started) / 1000;
  try {
    // One span per stage, so a slow document shows which stage was slow.
    let blocks;
    let scannedPages = 0;
    if (isImage(document.mimeType)) {
      // Nothing here decodes the image: its bytes go to the model as they are, so there is
      // no image parser for a hostile file to attack, and no extraction process to run.
      if (!imageReader) throw new UnprocessableFileError("unreadable_file");
      blocks = await withSpan("document.read_image", { "atlas.document.type": document.mimeType }, async () =>
        readImage(imageReader, await buffer(await storage.get(document.storageKey)), document.mimeType),
      );
    } else {
      const extraction = await withSpan("document.extract", { "atlas.document.type": document.mimeType }, async (span) => {
        const content = await buffer(await storage.get(document.storageKey));
        const found = await extract({ mimeType: document.mimeType, content });
        span.setAttributes({ "atlas.document.size": content.length, "atlas.document.scanned_batches": found.scanned.length });
        return found;
      });
      // Scanned pages are read outside the extraction process: it has no network or key, on purpose.
      scannedPages = extraction.scanned.reduce((n, b) => n + b.pages.length, 0);
      const read =
        pageReader && scannedPages > 0
          ? await withSpan("document.read_scans", { "atlas.document.scanned_pages": scannedPages }, () => readScans(pageReader, extraction.scanned))
          : [];
      blocks = byPage([...extraction.blocks, ...read]);
    }
    if (blocks.length === 0) throw new UnprocessableFileError("no_text");
    const chunks = chunkBlocks(blocks);
    // Before the transaction: never hold database locks while waiting on the network.
    const texts = chunks.flatMap((chunk) => {
      const title = [document.name, chunk.section].filter(Boolean).join(" > ");
      return (chunk.rowTexts ?? [chunk.content]).map((text) => ({ title, text }));
    });
    const vectors = await withSpan("document.embed", { "atlas.document.chunks": chunks.length, "atlas.document.vectors": texts.length }, () =>
      embedder.embedDocuments(texts),
    );
    let next = 0;
    const embedded = chunks.map(({ rowTexts, ...chunk }) => {
      const [embedding, ...rowEmbeddings] = vectors.slice(next, (next += rowTexts?.length ?? 1));
      return { ...chunk, embedding: embedding!, rowEmbeddings };
    });
    const saved = await withSpan("document.store", {}, () => save(db, document, embedded, embedder.model));
    recordDocumentAttempt(took(), "ready", document.mimeType);
    log.info({ chunks: chunks.length, scannedPages, saved: saved !== null, agentRuns: saved?.queuedRuns.length ?? 0 }, "Document processed");
    // The runs are already saved; if Redis is down now, the sweep queues them later.
    for (const runId of saved?.queuedRuns ?? []) {
      await agentQueue?.add(runId).catch((err: unknown) => log.error({ err, runId }, "Could not queue agent run; the sweep will"));
    }
  } catch (err) {
    recordDocumentAttempt(took(), err instanceof UnprocessableFileError || attempt === MAX_ATTEMPTS ? "failed" : "retry", document.mimeType);
    if (err instanceof UnprocessableFileError) {
      log.warn({ err }, "Document cannot be processed");
      await fail(db, document, err.reason);
      return;
    }
    if (attempt === MAX_ATTEMPTS) {
      log.error({ err }, "Document processing failed for good");
      await fail(db, document, "processing_error");
      return;
    }
    throw err;
  }
}
