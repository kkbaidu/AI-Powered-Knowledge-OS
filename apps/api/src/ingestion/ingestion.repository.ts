import { randomUUID } from "node:crypto";
import { queueTriggeredRuns } from "../agents/triggers.repository.js";
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Database, DbExecutor } from "../db/client.js";
import type { Document } from "../documents/documents.repository.js";
import { chunkRowVectors, documentChunks, documents } from "../db/schema/index.js";
import type { Chunk } from "./chunk.js";

// A table's passage has a vector for each row: the first is its own, the rest beside it.
export type EmbeddedChunk = Omit<Chunk, "rowTexts"> & { embedding: number[]; rowEmbeddings: number[][] };
import type { FailureReason } from "./extract.js";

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

// The chunks and `ready` appear together or not at all. Returns false if the document was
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
      .set({ status: "ready", embeddingModel })
      .where(isCurrentAttempt(document))
      .returning({ id: documents.id });
    if (updated.length === 0) return null;

    const { id: documentId, workspaceId, organizationId } = document;
    const rows = chunks.map((chunk, position) => ({ ...chunk, rowEmbeddings: undefined, id: randomUUID(), position, documentId, workspaceId, organizationId }));
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      await tx.insert(documentChunks).values(rows.slice(i, i + INSERT_BATCH));
    }
    const vectors = chunks.flatMap((chunk, i) => chunk.rowEmbeddings.map((embedding) => ({ chunkId: rows[i]!.id, embedding })));
    for (let i = 0; i < vectors.length; i += INSERT_BATCH) {
      await tx.insert(chunkRowVectors).values(vectors.slice(i, i + INSERT_BATCH));
    }
    // In the same transaction: see queueTriggeredRuns.
    return { queuedRuns: await queueTriggeredRuns(tx, document) };
  });
}

export async function findUnfinished(executor: DbExecutor, untouchedSince: Date, limit: number): Promise<string[]> {
  const rows = await executor
    .select({ id: documents.id })
    .from(documents)
    .where(and(inArray(documents.status, [...UNFINISHED]), lt(documents.updatedAt, untouchedSince)))
    .orderBy(asc(documents.updatedAt))
    .limit(limit);
  return rows.map((r) => r.id);
}
