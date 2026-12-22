# ADR-068: Names in questions

- Status: accepted
- Builds on: [ADR-056](056-search-when-gemini-is-slow.md), [ADR-063](063-finding-one-row-of-a-table.md)

## Context

ADR-063 let a keyword match count beside meaning only when it is telling: every word of the
question, a code, or a word in at most two passages, which is usually a name. Its names were
tested only with made-up vectors. With the real model, two things went wrong.

- **An ordinary word that happens to be rare counted as much as a name.** In a team's few
  documents, "desk" or "somewhere" is in one passage. That passage went to the top of the keyword
  list, and the fusion put it above the passage the question was about. A small workspace is what
  most teams start with.
- **A full name counted only word by word.** In a staff list, "Akosua" and "Ofori" are each in
  several passages, so neither was rare, although "Akosua Ofori" is in one.

## Decision

1. **Two neighbouring capitalized words in the question are also looked for as a phrase**: a
   full name, or a product's ("Google Drive"). A comma, a possessive or a common word between them
   breaks the pair. At most 8 pairs.
2. **Keyword matches are ranked by how telling they are.** A code, or a pair of words found
   together in at most two passages, scores 2. A rare single word scores 1. Passages with the
   higher score come first; ties go, as before, to the passage with more of the question's words.
3. **Which passages count beside meaning is unchanged**: any score above 0, or every word.

| Decision | Why | Cost |
|---|---|---|
| Pairs of capitalized words only | Ordinary pairs ("database connections") are often rare as well. Counting every pair moved 3 of 32 everyday questions off first place | A name typed in lower case gets no pair, and is left to meaning, which found every one here |
| A sentence's first word may start a pair | Telling it from a name needs grammar. A pair that no passage contains, such as "Ask Kwame", changes nothing | None measured |
| Rank by score, keep the rare-word rule | ADR-063 kept rare words because a name can be the only clue ("Who is Kwabena?") | A rare ordinary word can still bring in a passage, just not ahead of a name |

## Results

`pnpm --filter @atlas/api eval:names` (new): 24 questions about a staff directory of 60 people,
whose first and last names repeat across rows. The name or code sits inside a longer question.
It runs twice, once among 4 other documents and once among every ADR.

| Right row's passage first | Before | After |
|---|---|---|
| Small workspace (directory and 4 docs) | 17 of 24 | **24 of 24** |
| Large workspace (directory and every ADR) | 21 of 24 | **24 of 24** |
| By meaning alone, for comparison | 19 of 24 | 19 of 24 |

- **ADR-063's 71 questions are unchanged**: every question ranks exactly where it did.
- **Speed is unchanged**: keywords over 10,000 matching passages took 62 ms, against 63 ms before.
- **An integration test** builds the trap: a directory where a name is in every passage but the
  full name in one, beside a note that is the only passage with "desk". It fails on the old code.
- **Answers, measured again** (`pnpm eval --answers`, 2026-12-22, `gemini-3.5-flash-lite`, all 81
  questions completed). This is the first measurement since ADR-063; this change doesn't affect it:

  | Measure | Result | ADR-041 (16 Dec) |
  |---|---|---|
  | Answered with every claim supported | 100% | 93.9% |
  | Unanswerable questions shown as "not found" | 100% | 100% after its fix |
  | Answers citing a relevant passage | 93% | 97% |
  | Citations that point to a relevant passage | 67% | |

## Known limitations

- **Table questions still lose first place to the keyword half.** On ADR-063's 25 table
  questions, meaning alone puts the right passage first 80% of the time; hybrid 60%. All are
  in the top 8, which the model reads. This change doesn't address it.
- **The names were chosen to be hard but are made up**, as are the questions. Rules compared on
  the same questions do somewhat worse on others.
- **Names in lower case get no pair.** Meaning found them here; a document full of similar rows
  might not.
- **Answers cite more than they need.** A third of citations point to a passage that isn't the
  answer's, usually beside one that is.

## Interview notes

- **Why weight instead of filter?** The keyword list feeds rank fusion, where only the order
  counts. A weight changes the order without dropping a match that might be the only clue.
- **Why does a small workspace matter so much?** Rarity is counted among the passages the person
  can see. With few documents, everything is rare, so rarity alone tells little. A phrase stays
  telling, because two words side by side are rare for a reason.
- **How did you find it?** By running the claim of an earlier decision against the real model,
  in a small workspace like a new team's, then printing, for each miss, how many passages had
  each word. The counts showed the culprit.
