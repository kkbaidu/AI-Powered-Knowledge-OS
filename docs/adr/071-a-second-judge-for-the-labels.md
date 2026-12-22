# ADR-071: A second judge for the labels

- Status: accepted
- Builds on: [ADR-070](070-every-passage-that-answers.md)

## Context

ADR-070 added 28 passages to the evaluation's labels, each read in full by one person. Its
main weakness was that one reader decided what "answers" means, and that labels were only
added for passages something had found.

## Decision

- **`pnpm --filter @atlas/api eval --judge`** asks the chat model, for every answerable
  question, which passages answer it. It reads the passages search returned and every labelled
  passage, in one numbered list that doesn't say which are labelled. It prints each passage
  where it and the labels disagree.
- **The judge decides nothing by itself.** Every disagreement was read by a person and settled
  in the labels, in either direction. A model that agrees with the labels is a check, not proof.
- **A label must match the passage it was meant for.** Labels are phrases, and a phrase can also
  appear somewhere else. Two did: "revokes the session" also matched a row about logging out,
  and "Search syntax stays strict" a list of tests. Both are longer now.

## Results

71 questions, 571 passages, no failed calls, about 8 minutes on the free tier.

| | Count | Judge right | Labels right |
|---|---|---|---|
| Labels the judge rejected | 17 | 5 | 12 |
| Unlabelled passages it accepted | 14 | 11 | 3 |

- **Removed or tightened (5):** README's CI section for what local tests need, the invitation
  steps for a forwarded link, the 1,500-character table pieces for "how large are the pieces",
  and the two phrases above.
- **Added (11):** passages search found that answer, for 10 questions, among them how emails are
  compared, when the file is stored during an upload, and what a 404 for an organization means.
- **Kept against the judge (12):** most are tables and interview notes, like ADR-006's threat
  table: "`X-Forwarded-For` ignored unless a proxy hop count is configured" is the answer to
  "can someone fake their IP?". It rejected those it had to read past other rows to find.
- **Left out against the judge (3):** a Calendar error offered for a Drive question, an
  onboarding table that doesn't answer, and an invitation limitation that is no longer true:
  emails are confirmed now (ADR-038).

Retrieval scores don't change: every question already had its right passage first, or the same
rank. Citation precision, rescored on the two answer runs from 22 December:

| Citation precision | ADR-070 | Now |
|---|---|---|
| First run | 92% | **89%** |
| Second run | 98% | **97%** |

It fell because the two loose phrases no longer count passages they weren't meant for.

## Known limitations

- **The judge is the same model family as the answers.** A blind spot they share wouldn't show
  as a disagreement. A different model is a stronger check, at a cost.
- **It reads only what search returned.** A passage that answers but that search ranks below 8
  is still invisible to both the labels and the judge.
- **The judge is wrong about half the time it disagrees.** It is worth running after the labels
  or the documents change, not as a score.

## Interview notes

- **Why not let the model write the labels?** It was wrong in 15 of 31 disagreements. As a
  second reader it found 16 real mistakes in mine in eight minutes, which is what it's good for.
- **Why hide which passages are labelled?** A judge that sees the expected answer tends to agree
  with it. Unmarked, its yes and no are its own.
- **What surprised you?** Two labels I didn't write wrongly, but too loosely: a phrase is a
  pointer, and it pointed at more than one passage.
