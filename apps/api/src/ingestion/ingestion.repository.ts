import { randomUUID } from "node:crypto";
import { queueTriggeredRuns } from "../agents/triggers.repository.js";
import { and, asc, eq, inArray, isNotNull, isNull, lt, notExists, or, sql } from "drizzle-orm";
import type { Database, DbExecutor, Transaction } from "../db/client.js";
import type { Document } from "../documents/documents.repository.js";
import { agentRunCitations, calculations, chunkRowVectors, citations, documentChunks, documents, proposedEvents } from "../db/schema/index.js";
import type { Chunk } from "./chunk.js";

// A table's passage has a vector for each row: the first is its own, the rest beside it.
export type EmbeddedChunk = Omit<Chunk, "rowTexts"> & { embedding: number[]; rowEmbeddings: number[][] };
import type { FailureReason } from "./extract.js";
import { readerVersion } from "./readerVersion.js";

const UNFINISHED = ["uploaded", "processing"] as const;
const INSERT_BATCH = 500; // Postgres allows 65,535 parameters per statement

// Starts an attempt. Returns null when there is nothing to do: deleted, or already finished.
export async function startAttempt(executor: DbExecutor, documentId: string): Promise<Document | null> {
  const [row] = await executor
    .update(documents)
    .set({ status: "processing", processingAttempts: sql`${documents.processingAttempts} + 1` })
    .where(and(eq(documents.id, documentId), inArray(documents.status, [...UNFINISHED])))
    .returning();
  return row ?? null;
}

// Only the latest attempt may finish a document. A worker that stalled and was replaced
// still holds an old attempt number, so what it writes here matches no row.
const isCurrentAttempt = (document: Document) =>
  and(
    eq(documents.id, document.id),
    eq(documents.status, "processing"),
    eq(documents.processingAttempts, document.processingAttempts),
  );

export async function failDocument(executor: DbExecutor, document: Document, reason: FailureReason): Promise<void> {
  await executor
    .update(documents)
    .set({ status: "failed", failureReason: reason })
    .where(isCurrentAttempt(document));
}

// The chunks and `ready` appear together or not at all. Returns null if the document was
// deleted or taken over by another attempt in the meantime.
export function saveChunks(
  db: Database,
  document: Document,
  chunks: EmbeddedChunk[],
  embeddingModel: string,
): Promise<{ queuedRuns: string[] } | null> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(documents)
      .set({ status: "ready", embeddingModel, readerVersion: readerVersion(document.mimeType) })
      .where(isCurrentAttempt(document))
      .returning({ id: documents.id });
    if (updated.length === 0) return null;
    await insertChunks(tx, document, chunks);
    // In the same transaction: see queueTriggeredRuns.
    return { queuedRuns: await queueTriggeredRuns(tx, document) };
  });
}

async function insertChunks(tx: Transaction, { id: documentId, workspaceId, organizationId }: Document, chunks: EmbeddedChunk[]): Promise<void> {
  const rows = chunks.map((chunk, position) => ({ ...chunk, rowEmbeddings: undefined, id: randomUUID(), position, documentId, workspaceId, organizationId }));
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    await tx.insert(documentChunks).values(rows.slice(i, i + INSERT_BATCH));
  }
  const vectors = chunks.flatMap((chunk, i) => chunk.rowEmbeddings.map((embedding) => ({ chunkId: rows[i]!.id, embedding })));
  for (let i = 0; i < vectors.length; i += INSERT_BATCH) {
    await tx.insert(chunkRowVectors).values(vectors.slice(i, i + INSERT_BATCH));
  }
}

/* ───────────── reading again (ADR-064) ───────────── */

// Starts an attempt to read a ready document again. Null when nobody asked, or it's done.
export async function startRereading(executor: DbExecutor, documentId: string): Promise<Document | null> {
  const [row] = await executor
    .update(documents)
    .set({ reprocessAttempts: sql`${documents.reprocessAttempts} + 1` })
    .where(and(eq(documents.id, documentId), eq(documents.status, "ready"), isNotNull(documents.reprocessRequestedAt)))
    .returning();
  return row ?? null;
}

const isCurrentRereading = (document: Document) =>
  and(
    eq(documents.id, document.id),
    eq(documents.reprocessRequestedAt, document.reprocessRequestedAt!),
    eq(documents.reprocessAttempts, document.reprocessAttempts),
  );

// The document stays as it was, found by the passages it already has.
export async function failRereading(executor: DbExecutor, document: Document, reason: FailureReason): Promise<void> {
  await executor.update(documents).set({ reprocessRequestedAt: null, reprocessFailure: reason }).where(isCurrentRereading(document));
}

// The new passages take the place of the old in one step: a search finds one reading or the
// other, never both or neither. The old ones stay for the answers that cite them, and
// deleteReplacedChunks removes the rest. No agent runs: the document isn't new.
export function replaceChunks(
  db: Database,
  document: Document,
  chunks: EmbeddedChunk[],
  embeddingModel: string,
): Promise<{ queuedRuns: string[] } | null> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(documents)
      .set({ embeddingModel, readerVersion: readerVersion(document.mimeType), reprocessRequestedAt: null, reprocessFailure: null })
      .where(isCurrentRereading(document))
      .returning({ id: documents.id });
    if (updated.length === 0) return null;
    await tx
      .update(documentChunks)
      .set({ replacedAt: new Date() })
      .where(and(eq(documentChunks.documentId, document.id), isNull(documentChunks.replacedAt)));
    await insertChunks(tx, document, chunks);
    return { queuedRuns: [] };
  });
}

// An answer being written, or an agent run waiting for approval (a day at most), may be about
// to cite a passage that was just replaced. So none is deleted sooner than this.
const KEEP_REPLACED_MS = 2 * 24 * 60 * 60_000;

// Replaced passages that nothing cites, or whose citing answers have been deleted since.
export async function deleteReplacedChunks(db: Database, now = Date.now(), limit = 1_000): Promise<number> {
  const uncited = [citations, agentRunCitations, calculations, proposedEvents].map((table) =>
    notExists(db.select({ one: sql`1` }).from(table).where(eq(table.chunkId, documentChunks.id))),
  );
  const due = db
    .select({ id: documentChunks.id })
    .from(documentChunks)
    .where(and(lt(documentChunks.replacedAt, new Date(now - KEEP_REPLACED_MS)), ...uncited))
    .limit(limit);
  const deleted = await db.delete(documentChunks).where(inArray(documentChunks.id, due)).returning({ id: documentChunks.id });
  return deleted.length;
}

export async function findUnfinished(executor: DbExecutor, untouchedSince: Date, limit: number): Promise<string[]> {
  const rows = await executor
    .select({ id: documents.id })
    .from(documents)
    .where(and(or(inArray(documents.status, [...UNFINISHED]), isNotNull(documents.reprocessRequestedAt)), lt(documents.updatedAt, untouchedSince)))
    .orderBy(asc(documents.updatedAt))
    .limit(limit);
  return rows.map((r) => r.id);
}
