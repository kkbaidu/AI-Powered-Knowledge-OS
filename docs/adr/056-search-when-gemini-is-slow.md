# ADR-056: Search when Gemini is slow

Status: Accepted · Date: 2026-12-17

## Context
While testing images (ADR-055), a question whose answer was in a document came back "Not found in your documents". Asked again a minute later, it was answered and cited. There were two causes, and both are older than images:

- **The question's embedding timed out.** The API gave Gemini 5 seconds, with no retry, to turn a question into a vector. Measured from Atlas, the call usually takes 0.4–1 s, but some take 1.8 s, and one took 4.3 s. The slow ones don't follow idle time, so warming a connection wouldn't help: it's random slowness at Gemini's end.
- **The keyword fallback was close to useless for questions.** When the embedding fails, search uses keywords only (ADR-013). `websearch_to_tsquery` requires every word. With the `simple` configuration, which keeps all words so any language works, that includes "who", "the" and "is". A question typed as a sentence matched almost nothing. The retrieval eval (ADR-015) measured it: keyword-only search found the right passage for **1 of 32** natural-language questions.

So whenever Gemini was slow, a person got a confident "not found".

## Decision
- **Hedge the question's embedding.** If the first request hasn't answered within 1.5 s, a second request starts, and whichever answers first is used.
  - An attempt that fails early starts the second one at once.
  - Search falls back to keywords only when both have failed.
  - Each request may take up to 8 s, where the old limit was 5 s.
  - Only questions are hedged. Documents are embedded by the worker, which isn't in a hurry and retries on its own.
  - The cost is a second embedding request for the slow few. That's a fraction of a cent, far less than a wrong "not found".
- **Make plain questions match on any of their meaningful words.**
  - A question is split into words.
  - A short list of common English words is dropped ("who", "the", "is", "what"…). It's kept short on purpose: a word left in only adds a weak match, but a word taken out could never be found.
  - Passages matching *any* remaining word are candidates. They're ranked by how many different words they contain, then by Postgres's `ts_rank_cd`. A passage with all the words still comes first, so nothing an exact search found is lost.
  - Each word goes through `plainto_tsquery('simple', …)`, which reads it the way the document's text was indexed. So "no-go", "ERR_AUTH_401" and "v2.1" match as they were written.
- **Search syntax stays strict.** A query with "quoted phrases" or an `-excluded` word means it, and still goes to `websearch_to_tsquery`. "or" isn't treated as syntax: it's common in questions ("a refund or an exchange?"), and any word can match anyway.
- **The same keyword search feeds hybrid search** (ADR-013), not only the fallback. The eval decided this was right. Hybrid results improved, as shown below.

## Results
- **Retrieval eval** (ADR-015: 55 documents, 448 chunks, 36 answerable questions, top 8):

  | | Before | After |
  |---|---|---|
  | Keywords only, natural questions: hit@8 | 0.031 | **0.688** |
  | Keywords only, natural questions: MRR | 0.031 | **0.41** |
  | Keywords only, exact-code questions | 1.0 | 1.0 |
  | Hybrid, natural questions: hit@1 | 0.531 | **0.563** |
  | Hybrid, natural questions: hit@3 | 0.75 | **0.781** |
  | Hybrid, natural questions: hit@8 | 0.938 | 0.938 |
  | Hybrid, natural questions: MRR | 0.656 | **0.697** |

  Not every question moved up. `pool` and `email-case` dropped out of the hybrid top 8, while others rose into the top 3. hit@8 is unchanged overall.
- **Unit tests:**
  - choosing the words, dropping common ones, keeping codes whole;
  - what counts as search syntax, and the cap on the number of words;
  - hedging:
    - one request when the first is fast;
    - a second when it's slow, taking whichever answers first;
    - an immediate retry after an early failure;
    - failing only when both attempts have;
    - documents never hedged.
- **Integration tests:**
  - with Gemini down, a sentence question finds its passage, with the passage matching more words first;
  - a query with search syntax stays strict.
- **Totals:** API 361 unit and 391 integration tests, web 81. Lint and typecheck are clean.

## Known limitations
- **The losing hedge request isn't cancelled.** It runs until it answers or times out, and its result is thrown away. Cancelling it would need a signal through the embedding interface, which isn't worth it for one small request.
- **The common-word list is English.** Questions in other languages keep their common words, which adds weak matches but loses nothing.
- **No stemming.** "refunds" doesn't match "refund", as before. The `simple` configuration is kept, because a language-specific one would mishandle other languages and codes. Meaning search covers word forms when it's available.
- **1.5 s and 8 s are judgement calls,** taken from a handful of measurements. The `embeddings` latency metric (ADR-023) will show whether they need tuning in production.

## Interview notes
- *Why hedge instead of retrying after a timeout?* A retry only starts once the first attempt has failed, so a slow call costs the whole timeout plus a second call. A hedge starts the second request while the first is still running, so a slow first call costs about 1.5 s more, not 5. It's the standard answer to tail latency, which is what this was.
- *Why not just raise the timeout to 30 seconds?* A person is watching a spinner. Waiting 30 s for one slow request is worse than hedging after 1.5 s. And when Gemini is really down, a long timeout only delays the keyword fallback.
- *Doesn't matching any word flood the results with noise?* Ranking by how many different question words a passage contains puts passages with all of them first. Fusion (ADR-013) then combines that ranking with meaning search. The eval is how I checked the noise didn't win: hybrid got better, not worse.
- *How did you know the fallback was the real problem, not just the timeout?* The eval scores keyword-only search on its own, and it found 1 of 32. Even with perfect timeouts, any Gemini outage would have meant "not found" for nearly every question.
