import { and, asc, cosineDistance, desc, eq, gte, sql, type SQL } from "drizzle-orm";
import type { DbExecutor, Transaction } from "../db/client.js";
import { documentChunks, documents, workspaces } from "../db/schema/index.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";

export const CANDIDATES = 40; // per method, before fusing

export interface SearchScope {
  viewer: WorkspaceViewer;
  workspaceId?: string;
}

const columns = {
  id: documentChunks.id,
  content: documentChunks.content,
  section: documentChunks.section,
  page: documentChunks.page,
  documentId: documents.id,
  documentName: documents.name,
  workspaceId: workspaces.id,
  workspaceName: workspaces.name,
};

// Every search filters through this: the caller's visibility rule (ADR-009) is part of the
// query, so a chunk they may not see is never read, ranked or returned. Both queries join
// documents and workspaces, which this condition refers to.
function searchable(executor: DbExecutor, { viewer, workspaceId }: SearchScope, extra: SQL) {
  return and(
    visibleTo(executor, viewer),
    eq(documents.status, "ready"),
    workspaceId ? eq(workspaces.id, workspaceId) : undefined,
    extra,
  );
}

export type ChunkHit = Awaited<ReturnType<typeof searchByKeywords>>[number];
// Cosine distance from the question: 0 is the same direction, 1 unrelated, 2 opposite.
export type VectorHit = ChunkHit & { distance: number };

// Nearest chunks by meaning. Only chunks embedded by the same model as the question: vectors
// from different models cannot be compared.
export async function searchByVector(
  tx: Transaction,
  scope: SearchScope,
  question: number[],
  model: string,
): Promise<VectorHit[]> {
  // The HNSW index finds the nearest vectors first and filters after. Without this, a
  // workspace whose chunks are not among the first ~40 overall would get few or no
  // results. Iterative scans (pgvector 0.8) keep reading the index until enough pass.
  await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
  const distance = cosineDistance(documentChunks.embedding, question);
  const rows = await tx
    .select({ ...columns, distance: sql<number>`${distance}`.mapWith(Number) })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .where(searchable(tx, scope, eq(documents.embeddingModel, model)))
    .orderBy(asc(distance))
    .limit(CANDIDATES);
  return rows;
}

// Chunks containing the words, best first. websearch_to_tsquery accepts anything a person
// types ("quoted phrases", -excluded, or) and never fails on odd input.
export function searchByKeywords(executor: DbExecutor, scope: SearchScope, text: string) {
  const query = sql`websearch_to_tsquery('simple', ${text})`;
  return executor
    .select(columns)
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .where(searchable(executor, scope, sql`${documentChunks.searchVector} @@ ${query}`))
    .orderBy(desc(sql`ts_rank_cd(${documentChunks.searchVector}, ${query})`), asc(documentChunks.id))
    .limit(CANDIDATES);
}

// One document's chunks in reading order, from `fromPosition`, under the same rules as
// search: a document the caller may not see, or outside the scope, returns nothing.
export function readDocumentChunks(
  executor: DbExecutor,
  scope: SearchScope,
  { documentId, fromPosition, limit }: { documentId: string; fromPosition: number; limit: number },
) {
  return executor
    .select({ ...columns, position: documentChunks.position })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .where(
      searchable(
        executor,
        scope,
        and(eq(documentChunks.documentId, documentId), gte(documentChunks.position, fromPosition))!,
      ),
    )
    .orderBy(asc(documentChunks.position))
    .limit(limit);
}
