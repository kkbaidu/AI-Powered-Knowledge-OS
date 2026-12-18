# ADR-064: Reading documents again

- Status: accepted
- Builds on: [ADR-011](011-document-processing.md), [ADR-040](040-source-viewer.md), [ADR-063](063-finding-one-row-of-a-table.md)

## Context

Atlas gets better at reading files, but only for files added afterwards. After ADR-063, a
handbook already in Atlas kept its poorly cut tables until someone deleted and uploaded it
again. Deleting it also took the evidence away from every answer that cites it.

Processing a document again the ordinary way has the same two problems. It would vanish from
search while it is read, and its old answers would lose their sources.

## Decision

1. **Each document records which version of the reading code made its passages.** The current
   version is kept per file type (`ingestion/readerVersion.ts`) and raised by hand when that
   type is read better. Word and Markdown are at 2; everything else is at 1.
2. **The documents page offers to read the older ones again**, all at once. Anyone who may add
   documents can do it, and it is in the audit log.
3. **A document stays ready while it is read.** The new passages replace the old in one
   transaction, so a search sees one reading or the other. If the new reading fails, nothing
   changes and the page says so.
4. **Replaced passages are hidden from search but kept while an answer cites them.** The answer
   goes on showing the text it was written from. Opened in its document, every current passage
   that holds that text is marked.
5. **A document whose processing kept failing can be tried again**, without uploading it.

| Decision | Why | Cost |
|---|---|---|
| A person asks; nothing runs by itself | Reading costs embeddings, and a deploy that re-read every document could use up the day's limit | Someone has to click, in each workspace |
| A version per file type | A better Word reader says nothing about PDFs, and re-reading a scanned PDF costs model calls | Whoever improves a reader must raise its number |
| Keep cited passages; don't move citations to new ones | An answer's evidence is the text the model saw. Pointing it at other text would be a guess shown as a fact | Some old passages stay stored |
| Delete uncited ones after two days | An answer being written, or an agent run waiting for approval (a day at most), may be about to cite one | Two days of extra rows |
| A date on the document, not a new status | Everything that asks "is it ready?" keeps working, search included | The worker has two ways to start and finish |
| No agent runs | They react to new documents, and this one isn't new | None |

The old passage is matched to the new ones by the words they share. The closest is marked, and
so are its neighbours if at least 90% of their words were in the old passage. If nothing is
much like it, the old passage is shown by itself.

## Results

- Tests cover: search finding only the new passages, old answers keeping theirs, four failed
  attempts changing nothing, a stalled worker finishing late, the clean-up, permissions,
  archived workspaces and a lost queue.
- Tried in the browser with a real worker and made-up vectors. That showed a mistake the tests
  had missed: the viewer marked only one new passage, the introduction, and not the table row
  that held the answer. It now marks all of them.

## Known limitations

- Documents added since ADR-063 are offered too, though they already have the new passages.
  Nothing recorded a version until now.
- In a PDF or an image, only the closest passage is marked. Neither has a second version yet.
- Dates already found in a document (ADR-057) are not looked for again.
- There is no limit on how many documents one click reads. They wait in the same queue as new
  uploads, which can delay those.
- Changing the embedding model still needs its own step. This could do it, but the offer only
  looks at the reader version.

## Interview notes

- **How do you replace data that people are searching?** Build the new version beside the old
  and switch in one transaction. Readers never see a half-finished state, and a failure leaves
  the old version in place.
- **Why keep old passages at all?** A citation says "this is what the answer was based on". If
  the text under it changes, that stops being true, even when the new text is better.
- **What if two workers read the same document?** Each start adds one to an attempt number, and
  saving requires that number to be unchanged. The later start wins; the earlier one's result is
  thrown away.
- **Why not re-read everything after a deploy?** It spends money and rate limit nobody agreed
  to, and delays new uploads. An offer shows the cost to the person who benefits.
