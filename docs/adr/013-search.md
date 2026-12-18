# ADR-013: Hybrid search

Status: Accepted · Date: 2026-12-09

## Context
People need to find the chunks that answer a question, in the workspaces they may see. The
same search will later feed the AI chat (retrieval-augmented generation), so its quality and
its permission rule decide what the AI can say.

## Flow
`POST /organizations/:organizationId/search` with `{ query, workspaceId?, limit? }`

access checks (`document.read`) → rate limit (30 a minute per person) → embed the question
(Gemini, 5 s, no retries) → in one transaction: nearest chunks by vector, and chunks
matching the words → fuse both rankings → top `limit` (default 10, at most 50)

Each result has its text, heading path, page, document, workspace, score and `matchedBy`
(`meaning`, `keywords` or both).

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Hybrid: vectors and full-text search | Vectors find "money back" for "refunds"; words find `ERR_AUTH_401`, which means nothing to an embedding model | Two queries per search |
| Fuse by rank (Reciprocal Rank Fusion, k = 60). Since ADR-063, only telling keyword matches take part | Vector distances and keyword scores are on different scales and cannot be added. Ranks can. No weights to tune | Ignores how far apart the scores were. A reranking model could come later |
| `visibleTo` inside both queries | Hidden chunks are never read or ranked; filtering afterwards could leak them or leave too few results (ADR-009) | None |
| `hnsw.iterative_scan = relaxed_order` | The HNSW index finds the nearest vectors first and filters after. Without this, a caller whose chunks are not among the ~40 nearest overall gets nothing. A test forces this plan | Bounded by `hnsw.max_scan_tuples` (20,000) and by memory (`work_mem` × `hnsw.scan_mem_multiplier`), and still approximate: a tiny workspace in a huge table can get few or no vector results, and whether it does depends on how the index graph was built. The test used 2,000 nearer chunks and failed about one CI run in three; with 200 it still failed about one in four in CI (x86) and never in 300+ local runs (arm64, pgvector 0.8.7 and 1.0.0), so the miss comes from the index being approximate, not from the crowd's size. The test now retries twice: each try builds a fresh graph, while a real regression (iterative scans off) fails every try. Keywords still work, and Postgres usually searches a small workspace exactly anyway |
| Only documents that are `ready` and embedded by the current model | Vectors from different models cannot be compared | Documents disappear from vector results until they are processed again |
| Full text with the `simple` configuration, a generated column and a GIN index | No stemming or stop words, so codes, names and any language match exactly. Postgres keeps the column up to date | "refund" does not match "refunds" by keyword; vector search covers that |
| `websearch_to_tsquery` | Accepts anything a person types, quotes and minus signs included, and never errors | None |
| If embedding the question fails, keywords only (`mode: "keyword"`) | Worse results beat an error page. Without `GEMINI_API_KEY` the API starts and searches by keyword | The client should say results may be incomplete |
| Query in a POST body, not the URL | URLs are logged, and a question can be as confidential as a document | Not cacheable by URL, which we would not want anyway |
| Rate limit per person | Each search can cost an embedding call | 30 a minute may need tuning |

## Measured
On the local README (8 chunks, 3 copies), with Gemini: "how do I run the tests?" found the
CI section and "which database does it use" found the Stack section, by meaning alone.
"ADR-006" was found both ways. About 450 ms per search, nearly all of it Gemini.

## Known limitations
- Vector search always returns the nearest chunks, even unrelated ones. ADR-015 measured a
  distance cutoff and decided against one for now.
- Duplicate content in several workspaces shows up several times.
- No pagination, highlighting or reranking.

## Interview notes
- **Why hybrid?** Each method covers the other's blind spot: meaning versus exact tokens.
- **Why Reciprocal Rank Fusion?** Scores from different systems are not comparable; ranks are.
- **How does filtering interact with an approximate vector index?** The index returns the
  nearest overall and filters after, which can leave nothing. Use iterative scans, a
  partial index per tenant, or exact search when the filter is selective.
