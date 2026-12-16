# ADR-041: Grounded answers, or "not found"

Status: Accepted · Date: 2026-12-16

## Context
Atlas already answers only from retrieved passages, and it cites them. But a citation is a claim the model makes about itself. Nothing checked that the cited passage says what the sentence says. An answer could cite [1] for a fact that came from training data, merge two passages into something neither says, or answer a neighbouring question when the real one isn't covered.

For a team that needs trusted answers, that is the failure that matters. One confident, wrong, cited answer costs more trust than ten "I couldn't find it"s. The first release's promise (`docs/product/first-release.md`, feature 3) is therefore:
- check each sentence against its citations;
- say "not found" when the sources don't support the answer;
- say where it looked.

The target is at least 90% of evaluation answers with every sentence supported, and "not found" for questions the documents can't answer.

## What it does
- **The answer streams as before.** When it's complete, it is split into sentences (Unicode segmentation; a line break ends one, so list items count separately).
- **One extra model call checks it.** The same Gemini model gets the question, each sentence with the citation numbers it carries, and **only the passages those sentences cite**. It answers in JSON (Gemini's response schema), one verdict per sentence:
  - `supported`: every fact in the sentence is in its cited passages;
  - `unsupported`: something isn't, or it cites nothing;
  - `no_claim`: a lead-in, or "the documents don't cover X".
- **The answer gets one verdict:**

  | Verdict | When | What the person sees |
  |---|---|---|
  | grounded | every claim supported | the answer, "Every sentence is in its sources · Searched Operations" |
  | partial | some claims supported | the answer with unsupported sentences underlined (dotted), and a note saying so |
  | not_found | no claim supported, a refusal, or nothing retrieved | "Not found in your documents. Searched Operations…", with what the AI wrote one click away if it wrote anything |
  | unchecked | the check itself failed | the answer, with "Couldn't check this answer against its sources" |

- **The result is saved on the message** (`messages.grounding`, jsonb: verdict, each sentence's offsets and verdict, the workspaces searched). Reopening a conversation shows the same marks, and feature 4's quality view can count them.
- **Searched workspaces:** the conversation's workspace, or every workspace the person can see, by name, at the time of asking.
- **The prompt changed to make checking possible:**
  - every sentence that states a fact ends with its citation;
  - the not-found reply is one fixed sentence;
  - when only part of the question is answered, say which part isn't.
- **Streaming:** a `checking` event arrives after the last token, so the page can say "Checking each sentence against its sources…". `done` carries the grounding.
- **Evaluation:** `pnpm eval --answers` now reports `fullySupported` (answered questions with every claim supported, the 90% target) and `supportedSentences`. A question now counts as refused when the person would see "not found".

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| How to check | A second call to the same model, JSON out, per sentence | An NLI model (e.g. a cross-encoder) in the API; embedding similarity; asking the answering call to self-grade | Similarity says "on topic", not "says the same thing": "refunds take 5 days" and "refunds take 50 days" are near-identical vectors. An NLI model means a Python service or ONNX runtime to host and tune. Self-grading in the same call is the model marking its own homework. A separate, narrow call with only the cited text is the cheapest real entailment check available. |
| What the checker sees | Only the passages each sentence cites | All retrieved passages | The question is "do the citations hold?", not "is this true somewhere". It is also fewer tokens. |
| When | After the stream, before `done` | Buffer the whole answer and check before showing anything | Streaming keeps the first words under a second or two. The check then adds one short call (a few hundred output tokens, about 1–2 s). Hiding the answer until checked would double the wait for every answer to protect against the minority that fail. |
| Unsupported answers | Replaced by "not found", the draft behind a labelled toggle | Show it with warnings; delete it | A wrong answer with a warning is still read as an answer. Deleting it hides what the AI did, which the team will want when reviewing quality (feature 4). |
| Partly supported | Show it, underline what isn't backed | Treat as not found | A correct answer with one stray sentence is still useful, and the underline says exactly where to be careful. |
| When the check fails | Show the answer, marked unchecked | Hide it; retry | The person has already read it as it streamed. Hiding it after the fact is worse than an honest "not checked". The rest of the release doesn't depend on every check succeeding. |
| Underline colour | Muted, dotted, not red | Red, or a tinted background | Red means an error (the One Hue Rule, DESIGN.md). An unsupported sentence is a caution to check the source, and the text must stay readable. |
| Uncited sentences | Never "supported", whatever the checker says | Trust the checker | The release promises every claim backed *by a citation*. A sentence without one can be true but can't be checked by the reader. |

## Cost and latency
- **One extra call per answer.** It carries the cited passages (usually 1–3 of 2,000 characters) plus the answer, and returns a small JSON array. With `gemini-3.5-flash-lite` that is roughly a quarter of the answer call's input.
- **Saved without a call:** refusals and answers that cite nothing. Nothing in them can be supported, so they are judged directly.
- **The check's tokens are added to the answer's `input_tokens` and `output_tokens`,** so spend tracking stays true.

## Results
`pnpm eval --answers`, 2026-12-16, 46 questions on the repository's own docs with `gemini-3.5-flash-lite`. 42 completed; 4 hit Google's "high demand" 503 and are excluded.

| Measure | Result | Target |
|---|---|---|
| Answerable questions answered | 100% (33 of 33) | |
| **Answered with every claim supported** | **93.9%** (31 of 33) | ≥ 90% |
| Claims supported, over all answered sentences | 93.8% | |
| Answers citing a relevant passage | 97% | |
| Unanswerable questions shown as "not found" | 78% (7 of 9), 100% after the fix below | 100% |

- **The two that weren't supported were "unchecked", not unsupported.** Their check call hit the same 503, and they were shown with the "couldn't check" note, as designed.
- **The run found a flaw, now fixed.** Twice the model wrote the fixed not-found sentence *with* a citation ("I couldn't find that in your documents [1]."), and the checker called it supported, so a refusal counted as a grounded answer.
  - A sentence that says the documents don't cover something is now always `no_claim`, whatever the checker says.
  - A unit test pins it. Applied to the two cases, both become "not found" (9 of 9).
- **Answers vary by about one question between runs** (ADR-015), so treat these as ±3%.

## Known limitations
- **The checker is a model too.** It can call a paraphrase unsupported (a false alarm, shown as an underline) or miss a subtle contradiction. The evaluation set measures it; feature 4's flags will show where it disagrees with people.
- **Answers with code blocks aren't underlined.** The verdict and the note still show. Code is rare in document answers.
- **Sentence splitting is by Unicode rules.** An abbreviation like "e.g." can split a sentence early, and the two halves are then judged separately.
- **The searched workspaces are names at the time of asking.** A renamed workspace keeps its old name in older answers.

## Interview notes
- *Why not just trust the citations?* A citation is generated text like the rest of the answer. Models cite plausibly, not faithfully. The check makes the citation a claim that is tested.
- *How do you know the checker is right?* Two ways. Fixed cases: unit tests pin the rules, such as uncited sentences, skipped verdicts and malformed JSON. Measurement: the evaluation runs real questions through both calls. And the UI doesn't hide the disagreement: an underlined sentence still shows its citation, so a person can open the passage and judge.
- *Why the same model for checking?* Checking against two short passages is far easier than answering, and a small model does it well. A different provider would add a second API key, a second failure mode and a second data processor for confidential text. Switching later is a change of `ChatModel` only.
- *What happens to "not found" questions?* They are saved with their searched workspaces. That makes them exactly the list feature 4 shows admins: what people asked that the documents couldn't answer, and where it looked.
