# ADR-073: Opening a document from its workspace's list

Status: Accepted · Date: 2026-12-22

## Context
On the Documents page, a file could only be downloaded. To check that `contract-v3-final.pdf` is really the signed one, a person had to download it, find it in their Downloads folder and open it in another app. Uploads are often near-duplicates, so "is this the right file?" comes up whenever someone is about to rely on one, delete one, or point an agent at a workspace.

A full document viewer already exists, built for citations (ADR-040): a PDF's real pages through pdf.js, a reading view of a Word, Markdown or text document's passages with their headings, images with what Atlas read from them (ADR-055), and spreadsheets as tables (ADR-061). It is reached only from a citation, because its API is keyed by the cited chunk.

## What it does
- **The name opens the document.** In the list, the name of a ready document is a button ("Open contract.pdf" to a screen reader). It opens the viewer across the main column, with Back to the workspace and Download in the bar. Escape steps back to the list, as it steps back from a source's document.
- **Documents that can't be opened say why**, in the row under the name:
  - waiting or processing: "It can be opened once Atlas has read it";
  - failed: "It can't be opened here, as Atlas couldn't read it. Download has the original."
  - A ready document that is being read again (ADR-064) opens as it is read now.
- **The API:** `GET /organizations/:org/workspaces/:ws/documents/:documentId/passages` returns exactly what the sources route returns (ADR-040): the document, its workspace, and its current passages in order. `chunkId` is null and `citedIds` is empty, so the viewer opens at the start with nothing marked.
  - A document that isn't ready answers 409 `DOCUMENT_NOT_READY`.
- **The viewer is the same component** (`DocumentView`). With nothing cited, a PDF opens at page 1 and has no "Back to the passage", the reading view doesn't scroll, a spreadsheet shows its first rows, and an image's note doesn't mention a marked passage.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Where the route lives | Under the workspace's documents, beside `/content` | Under `/sources`, keyed by document | The list already knows the workspace, and the download route is right beside it. Mounted there, the route passes through `requireWorkspace`, which applies the same `visibleTo` rule as the sources route's join, so there is one visibility rule, checked in one way for each kind of address. |
| What it returns | The sources route's shape, nothing cited | A new "document contents" shape | The viewer then needs no second code path: "nothing cited" is just an empty list of ids to mark. |
| Not-ready documents | 409, and no Open in the row | Opening an empty viewer, or the raw file | A processing document has no passages yet, and a failed one may never have any. Showing an empty page would look like a broken file. The row says why instead, and Download still has the original. |
| The action | The name, as in a file manager | An extra icon button | The row already has up to three icon buttons (dates, download, delete). The name is the largest target and where people click by habit. It looks like the name until hovered, so the list stays calm. |
| Where it opens | A screen in the Documents main column | The citation's side sheet | The sheet is part of the chat layout (`ChatApp`'s grid), and on the Documents page there is no answer to keep beside the document. A screen of its own gives the document the whole column, and the change stays out of `ChatApp`, which another branch is reworking (ADR-072). |

## Known limitations
- **The open document has no address of its own.** The viewer is a screen inside the workspace, so the address stays the workspace's (ADR-072) and the browser's Back leaves the workspace rather than closing the document. The in-app Back and Escape do close it. Giving it an address is a small follow-up once ADR-072 is merged.
- **Same limits as the viewer itself** (ADR-040): a DOCX shows its text, not its layout, and the whole PDF is fetched each time it's opened.

## Interview notes
- *How is access controlled on the new route?* The same rule as the sources route, `visibleTo` in SQL. Here it runs in `requireWorkspace`, before the handler: a workspace you can't see is a 404, the same as one that doesn't exist. The document is then looked up by id *and* workspace id, so a visible workspace's address can't be used to open a document from a private one. Integration tests cover a private workspace, another workspace's address, and another organization.
- *Why not reuse the chunk route with the document's first chunk?* The client would need a chunk id it doesn't have, and the first chunk would be marked as if it were cited. A document id is what the list holds, so it asks by document.
- *Why 409 and not 404 for a processing document?* It exists and you may see it. It just can't be shown yet. 404 would tell the viewer it was deleted, which is wrong and would read as a bug.
- *Why is there a 409 case in the viewer at all, when the list hides Open?* The list can be a few seconds stale: in another tab, someone may delete the file, or click Try again on a failed one, which sends it back to processing. The viewer then says "can be opened once Atlas has read it" instead of a generic error.
