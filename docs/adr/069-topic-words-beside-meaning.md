# ADR-069: Topic words beside meaning

- Status: accepted
- Builds on: [ADR-063](063-finding-one-row-of-a-table.md), [ADR-068](068-names-in-questions.md)

## Context

On ADR-063's 25 table questions, meaning alone put the right passage first 20 times. Search,
which adds the keyword list, managed 15. It was still in the top 8 every time, so the model
read it, but it was less often the passage cited first.

The evaluation's new `--explain` option shows, for each question that keywords made worse,
which words the winning passage matched and how many passages hold each. Of 8 such questions
(7 on tables, 1 everyday), 6 lost to one rare lowercase word: "passwords", "remember", "inject",
"colleagues", "sign-ups", "telemetry". Rank fusion rewards a passage found by both lists, so a
passage that merely mentions the topic word once, and is a little further in meaning, beat
the one that answers.

These words name the topic. Finding the topic is what meaning is good at. ADR-063 let a rare
word count because it is usually a name, and names are what meaning misses.

## Decision

- **Beside meaning, a rare single word counts only when the question capitalizes it**, as a
  name ("Who is Kwabena?"). Codes and capitalized pairs ([ADR-068](068-names-in-questions.md))
  are unchanged, and so is a passage with every word of the question.
- **A rare lowercase word still orders the keyword list**, after the telling matches. When the
  question can't be embedded (ADR-056), that list is all there is.

| Decision | Why | Cost |
|---|---|---|
| Capitals as the sign of a name | It needs no list of names and no model, and people write names with capitals | A name typed in lower case counts only through meaning, or with every word |
| Keep "every word" | It costs 2 questions here, but carries most keyword questions that aren't codes | Those 2 stay below meaning alone |

## Results

`pnpm --filter @atlas/api eval` (retrieval, cached vectors, 68 documents, 610 passages):

| Right passage first (hybrid) | Before | After | Meaning alone |
|---|---|---|---|
| Table questions | 15 of 25 | **19 of 25** | 20 of 25 |
| Everyday questions | 28 of 32 | **29 of 32** | 28 of 32 |
| Questions with codes | 14 of 14 | 14 of 14 | 12 of 14 |
| Names test (ADR-068), small and large workspace | 24 and 24 of 24 | 24 and 24 of 24 | 19 of 24 |

- Every right passage is still in the top 8, for every question.
- **Keyword search alone**, when Gemini is unavailable, moved slightly: one everyday question left
  its top 8 (0.563 to 0.531), and table questions' MRR went from 0.451 to 0.445.
- **Speed is unchanged**: 10,000 matching passages, 65 to 70 ms against 75 ms before, each run alone.
- **An integration test** has a refunds passage and the only passage with "colleagues". Asked how
  colleagues get their money back, refunds comes first, and "colleagues" isn't counted. Written
  as a name, "Kitchen", the rare word still counts. It fails on the old code.

## Known limitations

- **2 table questions still lose first place**, to passages with every word of the question
  ("viewer", "cited", "passage", "PDF", "page"). A long question whose words are all common in
  the documents isn't telling; the rule doesn't know that yet.
- **The rules were tuned on these questions.** The table questions were written before ADR-063's
  fix, not for this one, but expect somewhat less on others.
- **Lowercase names in spreadsheets.** Spreadsheet rows have no vectors of their own (ADR-063),
  so a name typed in lower case there is found only with every word of the question.

## Interview notes

- **Why not just lower the keyword list's weight?** Rank fusion counts positions, and a passage in
  both lists beats one first in a single list. The gap between first and second by meaning is
  tiny (1/61 against 1/62), so any weight large enough to help with codes and names also let a
  topic word win. Deciding what may enter the list was the cleaner control.
- **How did you find it?** By printing, for each question that got worse, the winning passage's
  words and how many passages hold each. The same pattern showed in 6 of 8, which also told me
  what to leave alone.
