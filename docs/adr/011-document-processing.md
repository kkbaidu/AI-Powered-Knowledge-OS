# ADR-011: Document processing in a background worker

Status: Accepted · Date: 2026-12-08

## Context
An uploaded file is not searchable. Its text has to be extracted and split into chunks: the
pieces that search will find and the AI will read and cite. That is slow, can fail, and
opens files we do not trust, so it happens outside the API.

## Flow
API saves the row (`uploaded`) → adds a job → worker starts an attempt (`processing`) →
extract text in a separate process → split into chunks → save chunks and `ready` together

| What goes wrong | What happens |
|---|---|
| The file is corrupt, has no text (a scan) or too much | `failed` at once, with a `failureReason` |
| Storage or the database is briefly down, or the parser dies | Try again after 10 s, 1 min and 10 min, then `failed` |
| Redis is down during an upload, or loses its jobs | The upload still succeeds. The sweep queues the document again |
| The worker crashes | BullMQ hands the job to another worker, or the sweep does |
| A file crashes the worker every time | `failed` after 4 attempts, because starts are counted in Postgres |

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| The document's status is the truth, Redis only a to-do list | Postgres and Redis cannot share a transaction. Every minute, documents unfinished for 5 minutes are queued again; the queue ignores ids it already has | A lost job waits about 5 minutes. An outbox table would be the next step if there were many kinds of events |
| Postgres counts attempts, not BullMQ | The count survives crashes and a lost Redis | One extra column |
| Only the latest attempt may save (fencing token) | A worker that stalls can wake up after it was replaced. Its attempt number is old, so its writes match no row | None worth naming |
| Extraction in a child process, with a 60 s limit, a heap limit and no environment variables | A hostile file can hang or crash only that process, and finds no secrets in its environment | A process start per file. It is not a full sandbox: it can still use the network and read files. Use a locked-down container in production |
| A separate worker process, same code base | Parsing never slows down requests, and workers scale on their own | Two processes to run |
| Chunks of at most 2,000 characters with 200 of overlap, cut at paragraphs, then sentences | About 500 English tokens: small enough to be about one thing, large enough to answer from. Well within the embedding model's 8,192-token input (ADR-012) | A starting point. Retrieval evaluation decides |
| A chunk never spans two headings, and stores its heading path and page | Text about two subjects matches neither well, and citations can say where an answer comes from | Short sections make short chunks |
| In Markdown, a paragraph opening with a short bold phrase ending in `.` or `:` (`**Health.** ...`) starts a subheading one level below the current heading (added 2026-12-09) | Many documents mark sections that way instead of with headings; otherwise a whole "Decisions" section about five subjects became one blurred chunk. Measured in ADR-015: hybrid hit@1 went from 0.50 to 0.63 | Ordinary bold at the start of a paragraph is left alone only if it does not end in `.` or `:`. Documents processed before this keep their old chunks until they are processed again |
| `workspace_id` on every chunk, tied to the document by a composite foreign key | Search can filter by workspace without a join, and the copy cannot be wrong | A wider foreign key |
| unpdf for PDF; fflate and a small reader for .docx | PDF is far too complex to write ourselves. A .docx needs one XML file, and reading it ourselves gives a hard limit against zip bombs | Headers, footnotes and table layout are ignored |

## Known limitations
- No OCR: scanned PDFs fail with `no_text`.
- PDFs have pages but no headings. Word headings are recognised by the English style ids.
- No way to retry a failed document except deleting and uploading it again.
- The heap limit does not cover all memory a parser can use. Give the worker's container a
  memory limit.

## Interview notes
- **How do you make sure no job is lost?** Do not rely on the queue to remember. The row
  says the work is unfinished, and a sweep queues it again.
- **What if a job runs twice?** It will: queues deliver at least once. Each attempt gets a
  number, and only the latest one can save, in one transaction.
- **What is a poison message?** A job that crashes its worker, gets redelivered and crashes
  the next one. Count starts, not failures, since a crashed worker reports nothing.
- **Why overlap chunks?** So a sentence at a boundary keeps its context in one of them.
