import { and, asc, cosineDistance, desc, eq, gte, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor, Transaction } from "../db/client.js";
import { documentChunks, documents, workspaces } from "../db/schema/index.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import { keywordTerms } from "./keywords.js";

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

// Chunks containing the words, best first (ADR-056). A plain question matches on any of its
// meaningful words, the chunks with the most of them first; a query written with search
// syntax ("quoted phrases", -excluded) goes to websearch_to_tsquery, which accepts
// anything a person types and never fails on odd input.
export function searchByKeywords(executor: DbExecutor, scope: SearchScope, text: string) {
  const terms = keywordTerms(text);
  const select = () =>
    executor
      .select(columns)
      .from(documentChunks)
      .innerJoin(documents, eq(documents.id, documentChunks.documentId))
      .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId));

  if (!terms) {
    const query = sql`websearch_to_tsquery('simple', ${text})`;
    return select()
      .where(searchable(executor, scope, sql`${documentChunks.searchVector} @@ ${query}`))
      .orderBy(desc(sql`ts_rank_cd(${documentChunks.searchVector}, ${query})`), asc(documentChunks.id))
      .limit(CANDIDATES);
  }
  // plainto_tsquery reads each word the way the document's text was read, so "no-go" or
  // "ERR_AUTH_401" match as they were indexed; || joins them as alternatives.
  const each = terms.map((term) => sql`plainto_tsquery('simple', ${term})`);
  const any = sql.join(each, sql` || `);
  const matched = sql.join(
    each.map((q) => sql`(${documentChunks.searchVector} @@ ${q})::int`),
    sql` + `,
  );
  return select()
    .where(searchable(executor, scope, sql`${documentChunks.searchVector} @@ (${any})`))
    .orderBy(desc(matched), desc(sql`ts_rank_cd(${documentChunks.searchVector}, ${any})`), asc(documentChunks.id))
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

// Every passage of the tables that the given passages are part of, in order, with their
// exact rows. Under the same rules as search, though the ids come from a search: what may
// be seen is decided here, not by whoever calls.
export async function tableRows(executor: DbExecutor, scope: SearchScope, chunkIds: string[]) {
  const found = alias(documentChunks, "found");
  const table = (chunk: typeof documentChunks | typeof found) => sql`${chunk.rows}->>'table'`;
  const rows = await executor
    .select({ id: documentChunks.id, documentId: documentChunks.documentId, documentName: documents.name, rows: documentChunks.rows, foundBy: sql<string>`min(array_position(${sql`array[${sql.join(chunkIds.map((id) => sql`${id}::uuid`), sql`, `)}]`}, ${found.id}))` })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .innerJoin(found, and(eq(found.documentId, documentChunks.documentId), inArray(found.id, chunkIds), sql`${table(found)} = ${table(documentChunks)}`))
    .where(searchable(executor, scope, isNotNull(documentChunks.rows)))
    .groupBy(documentChunks.id, documents.name)
    .orderBy(asc(documentChunks.documentId), asc(documentChunks.position));
  // The best-ranked passage that led to each table.
  return rows.map((r) => ({ ...r, rows: r.rows!, foundBy: chunkIds[Number(r.foundBy) - 1]! }));
}
