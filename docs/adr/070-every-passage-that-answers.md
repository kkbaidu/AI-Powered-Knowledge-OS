# ADR-070: Every passage that answers

- Status: accepted
- Builds on: [ADR-015](015-evaluation.md)

## Context

The answer evaluation on 22 December reported citation precision of 67%: a third of the
passages answers cited were not "relevant". That reads like an answer pointing people to
passages that don't back it, which would cost trust in every answer. The plan was to fix the
citations.

First, the evaluation now records what each citation points to. Reading all 34 "extra"
citations next to their sentences, most named a second document that says the same thing as
the labelled one: the README and ADR-005 both list what integration tests need, and ADR-047's
interview notes also say why the server refuses to start. The repository states many facts
in more than one place: an ADR, its interview notes, the README and a later ADR.

**A product fix was built, then dropped.** The source check (ADR-041) was asked to also name
which of a sentence's cited passages state it, and Atlas removed the other numbers. Over 87
citations it removed one. Replaying the ten citations I had read as wrong, the checker kept
all ten, even with stricter wording. Read in full rather than by their first 420 characters,
all ten do back their sentences. The checker was right and my sample was wrong. A feature that
changes nothing measurable is only complexity, so it was reverted.

## Decision

- **A question can accept every passage that answers it**, not one. 28 passages that answer
  their question, each read in full, were added to 21 questions as labels.
- **A citation that only backs a side remark doesn't count.** Five stayed unlabelled: a Drizzle
  drawback cited in a "why not Prisma" answer, a fusion detail in an answer about a search
  function, a Calendar error in a Drive question, and two passages that say the smoke test is
  read-only without saying why.
- **Every label must match a passage**, not just one per question, or the evaluation refuses to
  run. Before, a mistyped second label would have matched nothing without anyone noticing.
- **The evaluation records each cited passage** (`citedSources` in `--json`), so a low score can
  be read, not guessed at.

## Results

Retrieval with cached vectors, on the same code, before and after the labels:

| Right passage first | Before | After |
|---|---|---|
| Hybrid, everyday questions | 29 of 32 | **31 of 32** |
| Hybrid, table questions | 19 of 25 | **22 of 25** |
| Hybrid, questions with codes | 14 of 14 | 14 of 14 |
| Meaning alone, table questions | 20 of 25 | 21 of 25 |

Both answer runs on 22 December, scored again with the new labels:

| Citation precision | Old labels | New labels |
|---|---|---|
| First run (103 citations) | 67% | **92%** |
| Second run (87 citations) | 78% | **98%** |

- **ADR-069's two remaining table questions were right all along.** `find-passage` and
  `google-reissued` lost first place to passages that answer them too. Hybrid search is no
  longer behind meaning alone on any question.
- **Keyword-only positions move by a place or two between runs**, for questions no label
  changed. Passages with equal scores are ordered by id, and ids are new on each run.
- **The second answer run was during a Gemini overload.** 3 questions failed, and the source
  check itself failed on 4 answers, which counts them as unsupported. Its "fully supported"
  figure (90%) says more about Gemini that hour than about Atlas.

## Known limitations

- **Labels were added from what was cited and retrieved.** A passage that answers but that
  nothing found is still unlabelled, so scores remain a lower bound, a higher one than before.
- **The judgment is mine.** Each passage was read in full against its question, but one reader
  decides what "answers" means. [ADR-071](071-a-second-judge-for-the-labels.md) added a model
  judge as a second reader, which found 5 labels to remove or tighten and 11 to add.

## Interview notes

- **What would you have shipped?** A change to how answers are saved, to fix a number. Reading
  the citations first showed the number was wrong, and testing the checker showed the fix would
  do nothing. The deliverable is the measurement.
- **How do you know the labels aren't flattering?** Each one was read in full against its
  question, five near misses were left out, and every label must match a passage. The scores
  are still a lower bound: nothing adds labels for passages that nothing found.
- **What did you get wrong?** I judged ten passages from their first 420 characters. The
  answer was further in. Read the whole thing before you decide.
