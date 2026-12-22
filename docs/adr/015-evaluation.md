# ADR-015: Retrieval and answer evaluation

Status: Accepted · Date: 2026-12-09

## Context
Search (ADR-013) and chat (ADR-014) worked on the handful of questions tried by hand. That
says nothing about how often they find the right passage, whether hybrid search earns its
second query, or where a vector-distance cutoff should go. Changes to chunking, prompts or
models need a number to compare before and after.

## How it works
`pnpm --filter @atlas/api eval [--answers] [--json file]` (needs the Quick start database
and `GEMINI_API_KEY`; not in CI, because it calls Gemini):

1. Creates a throwaway organization, uploads the repository's README and ADRs, and runs
   them through the real pipeline (extraction, chunking, Gemini embeddings).
2. Checks every label still matches a chunk, so an edited document cannot quietly turn a
   question into a miss.
3. Runs each question through vectors alone, keywords alone and hybrid search, and scores
   where the first relevant chunk lands.
4. Reports cosine distances and what each cutoff would keep and reject.
5. With `--answers`, asks the chat model every question and checks refusals and citations.
6. Deletes the organization.

The set (`src/eval/questions.ts`) has 46 questions: 32 paraphrased on purpose (few words
shared with the answer), 4 exact codes such as `INVITATION_INVALID`, and 10 with no answer
in the corpus. A label is a document plus a phrase the answering passage contains, not a
chunk id, so labels survive re-chunking.

| Metric | Meaning |
|---|---|
| hit@k | share of questions with a relevant chunk in the top k |
| MRR | mean of 1/rank of the first relevant chunk (0 if none): rewards putting it first |
| answered | answerable questions that got an answer rather than a refusal |
| correct refusals | unanswerable questions the model declined |
| cited a relevant source | answered questions citing at least one labelled passage |
| citation precision | labelled citations / all citations (a lower bound: labels list the passages that answer, as far as anyone has found them; ADR-070) |

## Results (gemini-embedding-2, gemini-3.5-flash-lite, 15 documents, 111 chunks)

| Retrieval, top 8 | n | hit@1 | hit@3 | hit@8 | MRR |
|---|---|---|---|---|---|
| vectors, paraphrased questions | 32 | 0.47 | 0.81 | 1.00 | 0.68 |
| keywords, paraphrased questions | 32 | 0.03 | 0.03 | 0.03 | 0.03 |
| **hybrid, paraphrased questions** | 32 | **0.50** | **0.81** | **1.00** | **0.70** |
| vectors, exact codes | 4 | 0.50 | 0.75 | 1.00 | 0.69 |
| keywords, exact codes | 4 | 1.00 | 1.00 | 1.00 | 1.00 |
| **hybrid, exact codes** | 4 | **1.00** | **1.00** | **1.00** | **1.00** |

Answers: 97% of answerable questions answered (35 of 36), 100% of unanswerable ones refused
(10 of 10, the prompt-injection attempt included), every answer cited a relevant passage,
and 77% of citations pointed at a labelled passage.

Cosine distance: the relevant chunk of an answerable question lay between 0.205 and 0.375
(median 0.29); the nearest chunk of an unanswerable one between 0.363 and 0.455 (median 0.40).

| Cutoff | answerable kept | unanswerable left with nothing |
|---|---|---|
| 0.30 | 66% | 100% |
| 0.35 | 94% | 100% |
| 0.40 | 100% | 50% |
| 0.45 | 100% | 10% |

## Changes measured

| Change | Chunks | Hybrid hit@1 | hit@3 | MRR | Answered | Citation precision |
|---|---|---|---|---|---|---|
| Baseline (above) | 111 | 0.50 | 0.81 | 0.70 | 35/36 | 0.77 |
| Bold lead-ins as subheadings (ADR-011) | 124 | **0.63** | **0.84** | **0.77** | 36/36 | 0.81 |

Paraphrased questions only for the retrieval columns; exact codes stayed at 1.0. The
chunking change moved four questions to rank 1, all in the two ADRs written with bold
lead-ins (`fail-fast`, `async-errors`, `liveness` from 4th, `readiness-timeout`), and no
question ranked lower. Their relevant chunks moved 0.05 to 0.11 closer to the question.
Answer columns vary by about one question between runs.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| **No distance cutoff, for now** | The two ranges overlap (0.363–0.375). 0.35 would cost 6% of answerable questions their passage; 0.40 would stop only half the off-topic ones. Without one, the model already refused 10 of 10 | Every off-topic question pays for a model call. Revisit with a larger, more varied corpus, where off-topic questions may sit further away |
| Keep hybrid search | Keywords alone find 3% of paraphrased questions, vectors alone rank exact codes first only half the time. Hybrid is best or equal on both | Two queries per search (ADR-013) |
| The corpus is the repository's own docs | Public, versioned, changes with the code, and needs no invented data. Anyone can rerun it | A single domain written by one author; real organizations' documents are messier |
| This ADR is excluded from the corpus (`EXCLUDED` in `run.ts`) | It quotes the questions and answers. The first run after it was written ranked it above the real passages (exact-code hit@1 fell from 1.0 to 0.5): test-set leakage | Any future document that discusses the questions must be added to the list |
| Labels are document + phrase, checked on every run | Survive re-chunking; a broken label fails loudly instead of counting as a miss | Phrases must be updated when documents are reworded |
| Deterministic scoring, no LLM judge | Repeatable and free. Refusal is detected by a narrow pattern, citations by labels | Does not judge whether an answer is complete or well written |
| Embeddings cached on disk (`.eval-cache/`, ignored by git), keyed by model and exact text | Reruns cost nothing and stay inside the free tier; a model change can never reuse old vectors | Delete the folder to start fresh |
| Runs the real pipeline against the development database, in its own organization, deleted afterwards | Measures the code that ships, not a copy | Needs the local services; leaves nothing behind unless the process is killed |
| A pause between chat calls (`--pause`, default 4 s) and longer embedding retries | Free-tier per-minute limits; the first run hit a 429 | A full run with answers takes about 5 minutes |

## What the evaluation found
- **Truncated answers were saved as complete.** One answer stopped mid-sentence during a
  network failure. The chat client ignored Gemini's `finishReason`; now anything other than
  `STOP` (no reason, `MAX_TOKENS`, `SAFETY`, `RECITATION`) is an error and the partial
  answer is saved as `failed`.
- **Headings drive chunk quality.** ADR-004 uses bold paragraphs instead of subheadings, so
  health checks shared a chunk with logging and validation and "Why doesn't the liveness
  check look at Postgres?" ranked 4th. Fixed by treating bold lead-ins as subheadings (see
  Changes measured).
- **Two labels were too narrow.** On review, `change-role` and `liveness` were answered
  correctly from a second passage in the same ADR. Both passages are now accepted. Labels
  were changed only where the other passage genuinely answers the question.
- **Answers vary between runs.** The same `liveness` question was answered in one run and
  refused in the next. Treat a single run's answer scores as ±1 question.

## Known limitations
- 46 questions are enough to compare changes on this corpus, not to make general claims.
- A refusal sometimes still cites a source ("I could not find it [1]").
- No measurement of latency or cost per question yet; the per-answer token counts are stored.

## Interview notes
- **How do you know retrieval works?** A labelled question set, hit@k and MRR, rerun on
  every change to chunking, embeddings or ranking.
- **Why not set a similarity threshold?** We measured one: the answerable and unanswerable
  ranges overlapped, and the model's refusal was already perfect. The data said no.
- **Why label by phrase, not chunk id?** Chunk ids change every time documents are
  re-chunked; a phrase pins the answer to its text.
- **What did evaluation find that tests didn't?** A truncated answer saved as complete. Unit
  tests only check the cases you think of; the evaluation ran real traffic shapes.
