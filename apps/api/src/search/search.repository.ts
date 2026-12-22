import { and, asc, cosineDistance, desc, eq, gte, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor, Transaction } from "../db/client.js";
import { chunkRowVectors, documentChunks, documents, workspaces } from "../db/schema/index.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import { capitalizedTerms, isCode, keywordPhrases, keywordTerms } from "./keywords.js";

export const CANDIDATES = 40; // per method, before fusing
const ROW_CANDIDATES = 80; // more, since several can be rows of one passage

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
    isNull(documentChunks.replacedAt), // passages of an earlier reading, kept for old answers (ADR-064)
    workspaceId ? eq(workspaces.id, workspaceId) : undefined,
    extra,
  );
}

export type ChunkHit = Omit<Awaited<ReturnType<typeof searchByKeywords>>[number], "exact">;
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
  const own = await tx
    .select({ ...columns, distance: sql<number>`${distance}`.mapWith(Number) })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .where(searchable(tx, scope, eq(documents.embeddingModel, model)))
    .orderBy(asc(distance))
    .limit(CANDIDATES);
  // The other rows of tables (ADR-063). Two queries, because one ordered by the nearer of two
  // columns could use neither index.
  const rowDistance = cosineDistance(chunkRowVectors.embedding, question);
  const byRow = await tx
    .select({ ...columns, distance: sql<number>`${rowDistance}`.mapWith(Number) })
    .from(chunkRowVectors)
    .innerJoin(documentChunks, eq(documentChunks.id, chunkRowVectors.chunkId))
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .where(searchable(tx, scope, eq(documents.embeddingModel, model)))
    .orderBy(asc(rowDistance))
    .limit(ROW_CANDIDATES);
  return nearestPerChunk([...own, ...byRow]).slice(0, CANDIDATES);
}

// A passage is as near as the nearest of its rows, and is listed once.
function nearestPerChunk(hits: VectorHit[]): VectorHit[] {
  const nearest = new Map<string, VectorHit>();
  for (const hit of hits.sort((a, b) => a.distance - b.distance)) if (!nearest.has(hit.id)) nearest.set(hit.id, hit);
  return [...nearest.values()];
}

// A word or phrase in this many passages or fewer is worth finding by itself: usually a name.
const RARE = 2;

// Chunks containing the words, best first (ADR-056). A plain question matches on any of its
// meaningful words, the chunks with the most of them first; a query written with search
// syntax ("quoted phrases", -excluded) goes to websearch_to_tsquery, which accepts
// anything a person types and never fails on odd input.
// `exact` (ADR-063): the passage has every word asked for, a code, or a word that is almost
// nowhere else. Rare means among the passages the caller may see, so it tells them nothing new.
// Exact passages come first, by how telling they are (ADR-068): a code or a rare pair of words
// from the question, such as a full name, counts twice as much as a single rare word. In a
// small workspace an ordinary word is often rare too ("desk" in one passage), and it used to
// count as much as the name the question was about.
// A rare word counts beside meaning only when the question capitalizes it, as a name (ADR-069).
// A rare lowercase word ("colleagues", "inject") names the topic, which meaning already finds:
// counting it put a passage that merely mentions the word above the one that answers. It
// still orders the keyword list, which is all there is when the question can't be embedded.
export function searchByKeywords(executor: DbExecutor, scope: SearchScope, text: string) {
  const terms = keywordTerms(text);
  if (!terms) {
    const query = sql`websearch_to_tsquery('simple', ${text})`;
    return executor
      .select({ ...columns, exact: sql<boolean>`true` })
      .from(documentChunks)
      .innerJoin(documents, eq(documents.id, documentChunks.documentId))
      .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
      .where(searchable(executor, scope, sql`${documentChunks.searchVector} @@ ${query}`))
      .orderBy(desc(sql`ts_rank_cd(${documentChunks.searchVector}, ${query})`), asc(documentChunks.id))
      .limit(CANDIDATES);
  }
  // plainto_tsquery reads each word the way the document's text was read, so "no-go" or
  // "ERR_AUTH_401" match as they were indexed; || joins them as alternatives.
  const each = terms.map((term) => sql`plainto_tsquery('simple', ${term})`);
  const any = sql.join(each, sql` || `);
  const has = (q: SQL) => sql`${documentChunks.searchVector} @@ ${q}`;
  const matched = sql.join(
    each.map((q) => sql`(${has(q)})::int`),
    sql` + `,
  );
  const rare = (q: SQL) => sql`(${has(q)} and count(*) filter (where ${has(q)}) over () <= ${sql.raw(String(RARE))})`;
  const phrases = keywordPhrases(text).map((phrase) => sql`phraseto_tsquery('simple', ${phrase})`);
  const names = capitalizedTerms(text);
  const telling = sql.join(
    [
      ...each.map((q, i) => (isCode(terms[i]!) ? sql`(${has(q)})::int * 2` : names.has(terms[i]!) ? sql`${rare(q)}::int` : sql`0`)),
      ...phrases.map((q) => sql`${rare(q)}::int * 2`),
    ],
    sql` + `,
  );
  const rareWords = sql.join(
    each.map((q, i) => (isCode(terms[i]!) || names.has(terms[i]!) ? sql`0` : sql`${rare(q)}::int`)),
    sql` + `,
  );
  // Ids first: counting reads every passage with any of the words, and their text would be
  // carried along for nothing.
  const best = executor
    .select({
      id: sql<string>`${documentChunks.id}`.as("best_id"),
      telling: sql<number>`(${telling})`.as("telling"),
      rareWords: sql<number>`(${rareWords})`.as("rare_words"),
      matched: sql<number>`(${matched})`.as("matched"),
      rank: sql<number>`ts_rank_cd(${documentChunks.searchVector}, ${any})`.as("rank"),
    })
    .from(documentChunks)
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .where(searchable(executor, scope, sql`${documentChunks.searchVector} @@ (${any})`))
    .orderBy(sql`"telling" desc, "rare_words" desc, "matched" desc, "rank" desc, "best_id" asc`)
    .limit(CANDIDATES)
    .as("best");
  return executor
    .select({ ...columns, exact: sql<boolean>`(${best.telling} > 0 or ${best.matched} = ${sql.raw(String(terms.length))})` })
    .from(best)
    .innerJoin(documentChunks, eq(documentChunks.id, best.id))
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, eq(workspaces.id, documentChunks.workspaceId))
    .orderBy(desc(best.telling), desc(best.rareWords), desc(best.matched), desc(best.rank), asc(best.id));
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
