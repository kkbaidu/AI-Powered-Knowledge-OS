# ADR-060: Slides as sources

Status: Accepted · Date: 2026-12-18

## Context
Teams keep decisions in decks: pricing, plans, onboarding. Atlas read PDFs, Word files, text and images, and left PowerPoint files and Google Slides out, so those answers were "not found". The launch checklist lists this as a gap pilot teams will notice. Spreadsheets are the other half of that gap, and come next: they need a different design.

## Decision
- **Atlas reads `.pptx`,** uploaded or in a synced Drive folder. Drive exports Google Slides as PowerPoint, as it already exports Google Docs as Word. Older `.ppt` files aren't read.
- **A slide is a section, named "Slide 3: Pricing".**
  - A passage never spans two sections, so it never mixes two slides.
  - The citation, the model's prompt, the source panel and the reading view already show sections. All of them name the slide with no migration and no API change.
- **Speaker notes are read, as their own section** ("Slide 3: Pricing > Speaker notes"). They often hold the reasoning the slide leaves out. Kept apart, an answer drawn from them says so.
- **Hidden slides are left out, but still counted,** so the numbers match PowerPoint's. Someone took them out of the talk, often because they're out of date, and Atlas shouldn't answer from them.
- **What is read from a slide:** text boxes, placeholders, and tables (a line per row). Dates, footers, slide numbers and Office's fallback copies are skipped.
- **The same defences as Word files:** the child process without network or secrets, a limit on the size of the parts read (now on their total, not each one), no general XML parser, and each slide read once however often the file lists it. The two formats share that code (`ingestion/ooxml.ts`).
- **A Google file too large to export is reported as too large.** Google stops at 10 MB, which a deck full of pictures passes. Before, it would have shown as a failed download.

| Choice | Decision | Alternative | Why |
|---|---|---|---|
| Where the slide number lives | In the section's name | The `page` column | `page` means a PDF page in the viewer, the prompt and the panel: each would need to learn the difference. And a passage can span two pages, but must not span two slides. |
| Parsing | Read the XML parts directly | A PowerPoint library, or converting to PDF | The text needed is in a few tags. A library parses much more of a hostile file. Converting needs LibreOffice in the image, and gives up the notes. |
| The viewer | The deck's text, slide by slide | Pictures of the slides | Drawing a slide needs that same converter. The text is what the answer used, and the file can be downloaded. |

## Results
- **A deck made in Keynote and exported to PowerPoint,** with notes, a table and a skipped slide, embedded and answered by the real Gemini models. One question drew on all three kinds of text, each cited correctly: a price from slide 2, who approved it from slide 2's notes, and a budget from slide 4's table. The skipped slide 3 didn't appear.
- **That deck found two mistakes** the hand-made test files didn't:
  - A title slide with notes lost its title, because the outline drops a heading that has only a sub-heading under it.
  - The reading view printed a title twice when it was the slide's only text.
- **Not tried live:** syncing Google Slides from a real Drive folder, and a file saved by PowerPoint itself.
- Tests cover the slide order, untitled slides, notes, hidden and empty slides, tables, long titles, hostile files, the Google Slides export, and the size limit.

## Known limitations
- **Pictures on slides aren't read,** nor are charts and SmartArt. A deck that is all screenshots fails with "nothing could be read". Exported as a PDF, its pages can be read as scans (ADR-048).
- **Text is read in the file's order,** which is usually the order shapes were added, not their place on the slide.
- **Speaker notes are visible to everyone who can see the document.** They already were, by downloading it, but Atlas makes them easier to find.
- **Drive files skipped before this change** are picked up by the next sync.

## Interview notes
- *Why a section and not a page number?* The unit that matters for retrieval is "don't mix two subjects in one passage", and sections already guarantee that. Reusing the concept meant the citation, the prompt and the viewer worked without being touched.
- *Why test with Keynote?* My fixtures encode what I believe a PowerPoint file looks like. Both bugs were in what I believed. A file from real software is the cheapest way to check that.
- *How do you parse an untrusted Office file safely?* It's a zip of XML. Limit what is unpacked by its total size, read only the parts and tags you need, resolve no entities, and do it in a process with no network, no secrets and a time limit.
