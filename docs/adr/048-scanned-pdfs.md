# ADR-048: Reading scanned PDFs

Status: Accepted · Date: 2026-12-17

## Context
Atlas read a PDF's text layer and nothing else. A scan is a picture of a page, with no text layer, so it failed with `no_text`. The first real Drive sync proved it: the one file in the folder was a scanned transcript. Contracts, signed agreements and forms, which the first release's teams depend on, are often scans. The first-release brief had left OCR out; it moves in now.

## Decision
- **Per page, not per file.** A PDF can mix typed pages with scanned ones, such as a contract with signed pages at the end. Each page is checked on its own:
  - typed pages keep their text layer;
  - only scanned pages are read from their images.
- **A page is a scan when it has fewer than 20 characters of text and images cover at least half of it.** unpdf's `inspectPages` measures both.
  - Text length alone was the first rule, and the tests caught its flaw: it also caught short typed pages and blank pages. A long report with blank separator pages could even have been refused as "too many scanned pages".
  - Requiring an image leaves blank and short pages alone.
- **The scanned pages are cut out into small PDFs,** 10 pages each, with `pdf-lib`. This happens inside the extraction process, which has no network and no secrets (ADR-011), because an uploaded file is untrusted. The worker never parses the file itself.
- **Gemini reads them, in the worker.** That is outside the sandbox, because it needs the API key.
  - Each batch is sent inline, as a PDF.
  - The prompt asks for an exact transcript: no summary, no corrections, no descriptions of images. Tables come back one row per line.
  - Temperature is 0, and the answer must be JSON in a fixed shape.
  - Pages are matched by the number Gemini gives, not by position. A page it skips stays empty, rather than shifting every later page onto the wrong number.
  - A transcript that is cut short, blocked or malformed is an error, so the job retries. It is never saved half-read.
- **The text joins the document as one block per page, with its real page number.** It goes through the same chunking, embedding and citations as typed pages, and a citation opens the scan at the right page.
- **At most 100 scanned pages per document,** which bounds what one upload can cost and how long it takes. Past that, the document fails with a new reason, `too_many_scanned_pages`, and the page says to split the file. Half-reading it would be worse: answers would silently miss pages.
- **The viewer is honest about scans.** A scanned page has no text to mark the passage on. The viewer now says "This page is a scan. Atlas read its text from the image", where before it said the passage's place couldn't be found. Both notes now sit above the page, not below it, where nobody saw them without scrolling.
- **PDFs that already failed as `no_text` get another chance.** Migration 0021 sets them back to "uploaded", and the worker's sweep queues them within minutes.

## Results
- Unit tests:
  - spotting scans, splitting out their pages, and batching;
  - the 100-page limit;
  - a page reader against a stand-in Gemini (order, skipped pages, retries, a cut-short or blocked answer, non-JSON);
  - mapping each read page back to its real page number.
- Integration tests:
  - typed and scanned pages together, in page order;
  - a 23-page scan read as batches of 10, 10 and 3;
  - blank pages left alone;
  - no page reader;
  - a blank scan;
  - more than 100 pages;
  - a failed read retried, saving nothing.
- Totals: API 330 unit and 359 integration tests, web 74. Lint and typecheck are clean.
- **End to end, with the real worker and Gemini:**
  - a generated scan with a random fact was signed up, uploaded, read, asked about and cited;
  - Gemini read the page in about 4 seconds;
  - the answer gave the fact, cited page 1, and passed the grounding check;
  - the viewer showed the scanned page with the new note.

## Known limitations
- **No highlight on scanned pages.** Marking the passage needs word positions on the image. Gemini returns text, not coordinates.
- **The transcript can be wrong.** Handwriting, poor scans and stamps can be misread. The grounding check (ADR-041) checks an answer against the transcript, not against the image. The viewer shows the real page, so a person can compare.
- **Cost.** Each scanned page is a Gemini request's worth of input and output, so a 100-page scan is 10 requests. It's still cheap at pilot volume, but it's the largest per-document cost Atlas has.
- ~~**Images other than PDFs** (a photo of a page, PNG or JPEG) aren't accepted uploads yet.~~ Done in ADR-055.

## Interview notes
- *Why not Tesseract, or AWS Textract?* Tesseract would run in the sandbox, which is appealing. But it is weak on poor scans and tables, and adds a native binary to the image. Textract is strong, but adds an AWS service and permissions, and doesn't run locally. Gemini is already a dependency, reads tables and messy scans well, and works the same locally and in production.
- *Why cut the PDF instead of sending the whole file?* Gemini charges for every page it is given. Sending a 200-page report to read its 3 signature pages would pay for 200. Small batches also keep each answer far from the output limit, so a long scan isn't cut short.
- *Why is a page a scan only if it has an image?* The first version used text length alone, and its own tests showed the problem: blank and short typed pages counted as scans. The image check is what separates "no text because it's a picture" from "no text because it's empty".
- *How do you know the reading is faithful?* Temperature 0, an explicit "exact transcript" instruction, and a fixed JSON shape. Pages are matched by number, and a cut-short answer is rejected rather than saved. A misread is still possible, which is why the viewer shows the original page next to the cited passage.
