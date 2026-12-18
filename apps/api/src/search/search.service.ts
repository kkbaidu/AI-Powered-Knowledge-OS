import type { EmbeddingProvider } from "../ai/embeddings.js";
import { recordSearch, withSpan } from "../telemetry/index.js";
import type { Calculation } from "../tables/query.js";
import type { Database } from "../db/client.js";
import { logger } from "../logger.js";
import { fuseRankings } from "./fuse.js";
import { searchByKeywords, searchByVector, type ChunkHit, type SearchScope } from "./search.repository.js";

export interface SearchDeps {
  db: Database;
  embedder?: EmbeddingProvider; // without one, search uses keywords only
}

export interface SearchResult {
  chunkId: string;
  text: string;
  section: string | null;
  page: number | null;
  document: { id: string; name: string };
  workspace: { id: string; name: string };
  score: number;
  matchedBy: ("meaning" | "keywords")[]; // why it was found, for people and for evaluation
  calculation?: Calculation; // set when Atlas worked it out over a whole spreadsheet (ADR-062)
}

// Hybrid search: by meaning (vectors) and by words (full text), fused by rank. Each covers
// the other's blind spot: "how do I get my money back" shares no words with "refunds", and
// "ERR_AUTH_401" means nothing to an embedding model.
export function search(
  deps: SearchDeps,
  scope: SearchScope,
  input: { query: string; limit: number },
): Promise<{ mode: "hybrid" | "keyword"; results: SearchResult[] }> {
  // The span carries counts, never the query: it is a person's own words.
  return withSpan("search", { "atlas.search.limit": input.limit }, async (span) => {
    const started = performance.now();
    const found = await runSearch(deps, scope, input);
    recordSearch((performance.now() - started) / 1000, found.mode);
    span.setAttributes({ "atlas.search.mode": found.mode, "atlas.search.results": found.results.length });
    return found;
  });
}

async function runSearch(
  { db, embedder }: SearchDeps,
  scope: SearchScope,
  { query, limit }: { query: string; limit: number },
): Promise<{ mode: "hybrid" | "keyword"; results: SearchResult[] }> {
  // Before the transaction, so no connection is held while waiting on Gemini.
  const question = await embedQuestion(embedder, query);

  const [byMeaning, byKeywords] = await db.transaction(async (tx) =>
    Promise.all([
      question && embedder ? searchByVector(tx, scope, question, embedder.model) : [],
      searchByKeywords(tx, scope, query),
    ]),
  );

  // Passages that share only some words with the question say little next to the ones nearest
  // in meaning, and pushed right answers out of the list (ADR-063). So beside meaning, only
  // exact matches count; without it, any match is better than none.
  const byWords = question ? byKeywords.filter((h) => h.exact) : byKeywords;

  const hits = new Map<string, ChunkHit>([...byMeaning, ...byWords].map((hit) => [hit.id, hit]));
  const meaningIds = new Set(byMeaning.map((h) => h.id));
  const keywordIds = new Set(byWords.map((h) => h.id));
  const scores = fuseRankings([byMeaning.map((h) => h.id), byWords.map((h) => h.id)]);

  const results = [...scores].slice(0, limit).map(([id, score]) => {
    const hit = hits.get(id)!;
    return {
      chunkId: hit.id,
      text: hit.content,
      section: hit.section,
      page: hit.page,
      document: { id: hit.documentId, name: hit.documentName },
      workspace: { id: hit.workspaceId, name: hit.workspaceName },
      score: Number(score.toFixed(6)),
      matchedBy: [
        ...(meaningIds.has(id) ? (["meaning"] as const) : []),
        ...(keywordIds.has(id) ? (["keywords"] as const) : []),
      ],
    };
  });
  return { mode: question ? "hybrid" : "keyword", results };
}

// Search keeps working when Gemini does not: worse results beat an error page.
async function embedQuestion(embedder: EmbeddingProvider | undefined, query: string): Promise<number[] | null> {
  if (!embedder) return null;
  try {
    return await embedder.embedQuery(query);
  } catch (err) {
    logger.warn({ err }, "Embedding the question failed; searching by keywords only");
    return null;
  }
}
