# ADR-012: Embeddings

Status: Accepted · Date: 2026-12-09

## Context
Keyword search cannot match a question to an answer that uses other words: "how do users
sign in?" and "the login flow uses OAuth". An embedding turns text into a list of numbers
(a vector) so that texts with similar meaning end up close together. Every chunk gets one
when it is processed; questions will get one at search time (next step).

## Flow
extract → split into chunks → **embed all chunks (Gemini)** → save chunks, vectors and `ready`
in one transaction

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| An `EmbeddingProvider` interface; Gemini is one implementation | Code depends on "embed these texts", not on Google. Tests use a fake, so CI needs no key and makes no network calls | Changing model still means embedding every document again: vectors from two models cannot be compared |
| `gemini-embedding-2` (stable since April 2026) | Current model, 8,192-token input, multilingual | Pinned in code, not config: changing it is a migration, not a setting |
| 768 dimensions instead of 3,072 | A quarter of the storage and memory, and pgvector's HNSW index allows at most 2,000. Google recommends 768 as a supported size | Slightly less precise. Measure with retrieval evaluation before changing |
| Each chunk is sent as `title: <file> > <heading path> \| text: <chunk>` | The model knows what the text is about: "Five days." alone means little. Google's documented format for documents; questions use `task: search result \| query: …` | The title is not stored with the vector |
| Vectors are normalized to length 1 | Cosine distance then compares only direction, and the same rule works for any model | None |
| Plain `fetch`, no Google SDK | One endpoint. The request is fully visible, and the API key goes in a header, never in a URL that could be logged | We follow API changes ourselves |
| Rate limits and overload (429, 5xx) are retried twice inside the request, honouring `Retry-After` | A short wait is cheaper than retrying the whole document, which would extract it again | A long outage falls back to the job retries (ADR-011) |
| Embed before the database transaction, not inside it | Never hold row locks while waiting on the network | None |
| `embedding_model` on each document | A question must be embedded by the same model as the chunks. This also lists which documents to process again after a change | One column |
| HNSW index, cosine distance | Fast approximate nearest-neighbour search without scanning every vector | Uses memory. Filtering by workspace together with the index needs care (next step) |
| Migration `0007` deletes old chunks and sends their documents back to `uploaded` | The vector column is `NOT NULL`; the sweep re-processes them | Run the worker with a key after migrating |

## Privacy
The worker sends document text to Google. On the free tier, Google says it may use what you
send to improve its products. Use test documents only on the free tier. Real customer data
needs the paid tier, where it does not, and a decision about which provider may see it.

## Known limitations
- The worker refuses to start without `GEMINI_API_KEY`, so documents wait until one is set.
- Free-tier rate limits are low. A large document may need the job retries to get through.
- No cost tracking or per-organization limit on embedding spend.

## Interview notes
- **What is an embedding?** A vector where distance means difference in meaning. It lets
  search find answers that share no words with the question.
- **Why not store vectors in a dedicated vector database?** One Postgres keeps vectors next
  to the permission data, so a search can filter by workspace in the same query (ADR-009),
  and there is one system to back up.
- **What happens when you change the model?** Old and new vectors are not comparable. Every
  chunk must be embedded again; `embedding_model` says which ones.
