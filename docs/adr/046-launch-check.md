# ADR-046: A launch check, from sign-up to a cited answer

Status: Accepted · Date: 2026-12-17

## Context
The first release promises one journey (`docs/product/first-release.md`): a team signs up, adds its documents, asks, and gets an answer it can check. Unit and integration tests cover each piece, with fake models. The smoke test (ADR-032) checks a deployed stack, but stops at registration. Nothing checked the whole journey on a real stack with the real model. A break between pieces would only be found by the first customer, for example:
- the outbox not sending;
- the worker not reading files;
- Gemini's answer losing its citations.

## Decision
- **`deploy/launch-check.mjs`** walks the journey over HTTP, as the web app does:
  1. sign up;
  2. open the confirmation email in Mailpit and confirm through its link;
  3. create an organization and a workspace;
  4. upload a short Markdown note and wait until it is ready;
  5. ask about it, reading the streamed answer;
  6. check that the answer is complete, states the fact, cites only the uploaded note, and isn't "not found";
  7. open the cited passage as the source viewer does, and check it holds the fact.
- **A fact no model could know.** The note invents a room name and a refund period, both random on each run. The answer can only contain that number if retrieval found the note. A fixed fact could pass from a cached or invented answer.
- **Plain Node 22, no dependencies,** so it runs on any machine and against any base URL:
  - `pnpm dev` (the API on 4000, or the web app on 3000, which proxies `/api/v1`);
  - `compose.production.yml` on 8080;
  - a staging stack.

  It prints each step with its time. A failure says which step failed and why, in one line.
- **Not for production, not in CI.**
  - It writes an account, an organization and a document, and production's smoke test stays read-only (ADR-032).
  - It needs a real Gemini key, which CI doesn't have, and it would cost a few requests per run.
  - It's the check to run before a launch and after any change to ingestion, retrieval or chat.

## Results
Run against the local API, with the worker, Mailpit and Gemini, it passed in about 7 seconds:
- the email arrived in 3 seconds;
- the document was ready in about 1 second;
- the answer stated the random number with citation [1] and was marked grounded;
- the passage opened.

When the API or Mailpit can't be reached, it says so in one line, without a stack trace.

## Known limitations
- **The data stays.** There's no way to delete an organization yet, so each run leaves a "Launch check" organization behind. That is harmless locally and on staging. Deleting an organization is a later feature.
- **One document type.** It uploads Markdown. PDFs and Word files are covered by the ingestion tests, not here.
- **It checks the API, not the pages.** A browser test (Playwright) would also catch a broken page. It is a larger tool to add and keep running; this check covers the server side of the promise first.

## Interview notes
- *How is this different from your integration tests?* Those run in-process, with fake models, one feature at a time. This runs against a real stack: real email, the worker, Gemini. It finds wiring faults no unit test can, such as a missing secret, a queue nobody reads, or a proxy that buffers the stream.
- *Why random facts?* So a pass proves retrieval worked. If the fact were fixed, a model could learn it, or a cache could replay it, and the check would pass with retrieval broken.
- *Why not run it in CI?* It needs a paid key and writes data. CI has the integration tests and the Compose smoke test. This one runs before a launch, by a person, and the ADR says so.
