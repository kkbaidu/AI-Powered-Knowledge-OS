# ADR-040: Opening a source at the passage

Status: Accepted · Date: 2026-12-16

## Context
A citation already opened a side sheet with the cited passage: document name, section, page and the chunk's text. That shows *what* the answer read. It doesn't show *where*: whether the passage really sits on page 14 of the contract, what comes before it, or whether it was quoted out of context. "Can I see exactly where it says that?" is the question the first release is built around (`docs/product/first-release.md`, feature 2).

What a chunk knows about its place: its position in the document, its heading path, and for a PDF the page it starts on. The original file is kept, and members can already download it.

## What it does
- **"Open at page N" / "Open in document"** under the passage widens the sheet into a document viewer. The answer stays beside it.
- **The API answers one question:** `GET /organizations/:org/sources/:chunkId` returns the document (name, type, workspace) and all its passages in order.
  - It's keyed by chunk, because that's what a citation holds, whichever workspace it came from.
  - The workspace visibility rule is in the query's join, as for citations. A private workspace's passage is "not found", the same as one that never existed.
- **PDF: the real page.** pdf.js, loaded only when a PDF is opened, renders the page to a canvas, opened at the page the passage starts on.
  - Its text layer lies over the drawing. The passage is found in that layer and marked.
  - The page after is marked too, when the passage carries on there.
  - The file comes through the existing download route, with the person's token.
- **Finding the passage on the page** compares letters and digits only. Extraction and pdf.js differ in spaces, line breaks, hyphenation and punctuation, never in the words.
  - The start of the passage (48 characters) is looked for on the page.
  - On the following page, its first 24 characters are looked for inside the passage.
  - If neither is found, the page is shown unmarked, with a note saying so.
- **DOCX, Markdown and text: a reading view** of the document's own extracted text.
  - Section titles become headings, and the passage is marked and scrolled to the middle.
  - Each chunk repeats the end of the one before (the overlap, so a boundary sentence keeps its context). The view prints it once, and marks the repeated start of the cited passage where it is printed.
- **Download original** is in the viewer's bar. Escape steps back to the passage, then closes.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| PDF rendering | pdf.js in the browser | Page images made on the server; the browser's own PDF viewer | The browser's viewer can't mark a passage, and a PDF in an iframe from an upload is a risk. Server images would mean a renderer in the worker and storage per page. pdf.js draws from the bytes the person may already download, and its text layer is what makes marking possible. |
| DOCX | A reading view of the extracted text | Word's layout: LibreOffice to PDF on the server, or docx-preview in the browser | Word documents have no fixed pages to cite, so their layout proves nothing. The extracted text is exactly what the AI read, which is the thing to check. A converter in the worker is a heavy image and a new attack surface; a browser renderer is fragile on real files. |
| How the place is found | Match the passage's text on the page | Store character offsets or boxes for each chunk at ingestion | It works for every document already processed, with no migration. Offsets would still need the same matching, because extraction and rendering never agree character for character. |
| Lookup | By chunk id, at organization level | By workspace and document | A citation holds a chunk id. Workspace-level routes would make the client find the workspace first, and an answer can cite several. |
| Where it opens | The source sheet, widened | A modal, or a new page | The Reading Room (DESIGN.md): the answer and its proof side by side, so the person can read one against the other. |

## Known limitations
- **A chunk spanning pages opens where it starts.** In a sparse PDF, one passage can cover several pages, and the whole of it is marked. Feature 3 (sentence-level grounding) will narrow the mark to the sentence that supports the claim.
- **Scanned PDFs** have no text layer, so the page shows unmarked (OCR is out of this release).
- **Tables and images in a DOCX** don't appear in the reading view, because they aren't extracted either. Download original has them.
- **The whole PDF is fetched each time it's opened** (`Cache-Control: private, no-store`, kept because uploads are confidential). This is fine at the 20 MB upload limit.

## Interview notes
- *Why not show a PDF in an `<iframe>`?* The file is untrusted input from any member. pdf.js renders it to a canvas, and runs none of the PDF's scripts or forms. The download route still sends it as an attachment with `nosniff`.
- *How do you find the passage when the text differs?* Normalise both sides to letters and digits, then search for a prefix. Mapping each normalised character back to its text piece turns the found range into the elements to mark. That's a few dozen lines, unit-tested against hyphenation and page breaks.
- *Why is pdf.js loaded lazily?* It's the largest dependency in the web app. Most sessions never open a PDF, so it's a dynamic `import()` on the first open, and the worker loads from its own file.
- *How does access control work for the viewer?* The same rule as everywhere else, applied in SQL: a chunk is only read if its workspace passes `visibleTo`. The file itself goes through the workspace document route, which checks membership again.
