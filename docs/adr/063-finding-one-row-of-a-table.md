# ADR-063: Finding one row of a table

- Status: accepted
- Builds on: [ADR-011](011-document-processing.md), [ADR-013](013-search.md), [ADR-056](056-search-when-gemini-is-slow.md)

## Context

Policies and handbooks put their rules in tables: one row per limit, fee or contact. A table
was read as one long paragraph, so a passage held rows about many subjects and its vector was
near none of them. Word tables were worse: every cell became a loose paragraph, and an empty
cell vanished, so a value could read as the answer to the wrong heading.

Merging hid a second problem. Keyword search matches any word of a question (ADR-056), and its
list counted as much as the list by meaning. Passages sharing two or three ordinary words with
the question pushed the right one down.

## Decision

1. **Tables are read as tables**, in Markdown and Word. They are cut only between rows, into
   passages of up to 1,500 characters that each repeat the headings.
2. **Each row has its own vector**, made from the headings and that row, leading to its
   passage. Search finds the row; the model reads it with the rows around it. The first row's
   vector is the passage's own, and the others are in `chunk_row_vectors`.
3. **Beside meaning, only telling keyword matches count:** the passage has every word asked
   for, or a code such as `ERR_AUTH_401`, or a word found in at most two passages the person
   can see (usually a name). When the question can't be embedded, every match still counts.
4. **The document view and the source panel show tables as tables.**

| Decision | Why | Cost |
|---|---|---|
| Vectors per row, passages of many rows | One passage per row ranked about as well, but a question that needs several rows would get eight at most | A second vector query, 9 ms for both over 10,000 passages and 10,000 rows |
| A new table; the old column stays | Nothing to move, and the old code keeps working during a deploy | The first row's vector lives apart from the others |
| Exact matches, not a smaller weight for all | Every weight tried lost either good matches by meaning or exact codes | Ordinary words no longer help beside meaning |
| Words in at most two passages count | In a long sheet or a PDF, a name can be the only clue | Some right answers move from first to second place |
| At most 500 row vectors per document | A very long table would otherwise cost a vector for each short line | Later rows share their passage's vector |
| Spreadsheets unchanged | They can have tens of thousands of rows, and totals read all of them (ADR-062) | One row there is found by its words, or by a blurred vector |

## Results

25 new questions were written from table rows drawn at random, and 10 from codes, before any
fix was tried. With the 36 from before that makes 71 (60 documents):

| Right passage | Before | After |
|---|---|---|
| In the top 8, which the model reads | 68 of 71 | 71 of 71 |
| In the top 3 | 57 of 71 | 69 of 71 |
| First | 39 of 71 | 56 of 71 |

- The rules were compared on these same questions, so expect somewhat less on others. The
  "every word" rule gave similar results for any threshold from 70% to 100% of the words.
- Keyword search alone, used when Gemini is unavailable, finds slightly fewer answers to plain
  questions: 0.594 in the top 8, from 0.656. Smaller passages hold fewer of the words.
- Keywords over 10,000 passages that all match: about 200 ms.
- A Word file written by pandoc keeps its rows together and its empty cells in place.

## Known limitations

- **Answers were not measured again.** Gemini's free daily limit ran out. The retrieval
  figures leave out ADR-041 and ADR-056 for the same reason: 15 of their vectors were not
  cached. No question's answer is in either.
- Names inside longer questions were covered by tests with made-up vectors only. With the real
  model, rare ordinary words outranked them; [ADR-068](068-names-in-questions.md) fixed that and
  measured answers again.
- Documents processed before this keep their old passages until someone has them read again
  ([ADR-064](064-reading-documents-again.md)).
- Tables in PDFs were plain text, with no rows to tell apart. [ADR-065](065-tables-in-pdfs.md)
  changed that for most of them.

## Interview notes

- **Why not just use smaller passages?** Search wants small pieces, because one subject makes
  one clear vector. The model wants large ones, because an answer may need the row above. Giving
  a passage several vectors serves both (often called small-to-big, or parent-document retrieval).
- **How did better vectors make hybrid search worse?** Rank fusion trusts both lists equally.
  That works when they are about as good. Once one is much better, the other mostly adds noise,
  so it should speak only when it is sure.
- **Why two queries instead of one?** A vector index serves one column, in order of distance.
  Ordering by the nearer of two columns could use neither index.
- **Does the rare-word rule leak anything?** No. Words are counted only over passages the
  caller may see, inside the same query that applies the permissions.
