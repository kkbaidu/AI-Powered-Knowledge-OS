# ADR-061: Spreadsheets as sources

Status: Accepted · Date: 2026-12-18

## Context
Prices, rotas, stock and budgets live in spreadsheets, and Atlas couldn't read them. Slides came first (ADR-060). A spreadsheet is harder, for three reasons:
- A row means nothing without its column headings, which may be 300 rows above it.
- What a cell shows isn't what the file stores: 1 March 2027 is `46447`, and 6% is `0.06`.
- Search finds *some* rows. People ask about *all* of them: totals, highest, "which ones".

## Decision
- **Atlas reads `.xlsx` and `.csv`,** uploaded or in a synced Drive folder. Drive exports Google Sheets as Excel, which keeps every sheet. Old `.xls` files aren't read.
- **Each passage is a small table that makes sense alone.** It repeats the title and headings, numbers its rows as the spreadsheet does, and is named for what it holds: "Prices, rows 31–60 of 412". As with slides, that name is the section, so there is no migration.
- **Values are written as the cell shows them,** from its number format. Dates are always written 2027-03-01, whatever the sheet's style, because 03/04/2027 means two different days.
- **Headings are found, not assumed to be row 1:** the first mostly full row of words near the top. A second table lower on the sheet gets its own.
- **Hidden sheets are left out,** like hidden slides. Hidden rows and columns are read, because a filter hides them too.
- **Answers are careful with part of a table:**
  - The model is told not to add up or count long tables itself, and not to call a list complete.
  - The check after the answer (ADR-041) is now told which rows each passage holds. It saw only the text before, so it couldn't tell 30 rows from a whole table.
  - Both get "low" thinking instead of "minimal".
  - These rules and the extra thinking apply only when a source is a table, so every other question gets the prompt it had before. Agents always have the rule, since they choose what to read as they go.
  - The page adds a note whenever a cited source holds only some of a table's rows. Code decides that, not the model.
- **Cited rows are shown as a table,** in the panel and in the document, with headings and row numbers that stay in place. The document opens at the cited rows and loads more on request.

| Choice | Decision | Alternative | Why |
|---|---|---|---|
| Passage | Rows with their headings repeated | A row per passage; a whole sheet | One row loses its neighbours and multiplies the passages. A whole sheet is too long to embed. |
| Parsing | Read the XML parts directly | A spreadsheet library | The same reasons as Word and PowerPoint: a hostile file meets far less code. The cost is our own number formats, which are tested by case. |
| Totals | Refuse, and point to the spreadsheet | Let the model add up; compute them in code | A model's sum over 90 rows can't be trusted. Computing needs a query tool over the rows: worth building, but a feature of its own. |
| Formats it can't follow | The plain number | A best guess | `[>=1000]0.0,"K"` read wrongly turns 500 into 0.5. An unformatted number is always true. |

## Results
- **A 90-row workbook made in Numbers and exported to Excel,** with real currency, percent and date cells, and a 900-row CSV, asked about with the real Gemini models. Single rows were found and cited correctly, including row 735 of the CSV.
- **Minimal thinking skims tables.** "Which branches does Ama manage in Ho?" has six matches. With the whole table in front of it, the model found 4, 5, 5 and 6 of them. With low thinking it found all six in six tries of seven, and five in the other, about half a second slower. In the app, before the change, it listed two, and "Every sentence is in its sources" was true.
- **The existing evaluation (ADR-015, ADR-041), 45 of 46 questions completed:** 97% of answered questions had every claim supported (93.9% in ADR-041), and every unanswerable one was refused. But 2 of 35 answerable questions were refused, where that run refused none.
  - The documents have grown since, so the cause isn't known. This run had the table rule in every prompt, though, which no question here needed.
  - So the rule now goes in only with a table. The evaluation was not run again after that: its questions now get the earlier prompt, apart from the check being told where each passage is from.
- **The tests found these before they shipped:** a sheet whose name holds a `>` vanished without an error, and Node decodes Windows-1252 as Latin-1, which loses the euro sign.

## Known limitations
- **Totals and counts over a long table aren't answered,** and "highest" only when search returns every row. The reply usually names the spreadsheet, but can be only "not found". A tool that runs these over the stored rows is the next step if teams ask for them. *Since done: [ADR-062](062-spreadsheet-totals.md).*
- **Lists can miss rows** that search didn't return, or, rarely, that the model skipped. That is why the note appears.
- **Formulas are read as their last saved result.** A file written by a program that never calculated them has none.
- **Charts, comments and images in a sheet aren't read.** Neither is a chart on its own sheet.
- **Very wide tables** are written as "heading: value" lines, and shown that way.
- **Not tried live:** a Google Sheet from a real Drive folder, and a file saved by Excel itself.

## Interview notes
- *What is hard about RAG over spreadsheets?* Retrieval returns parts, and questions about tables are often about the whole. Good parsing doesn't fix that. So the system has to know when it holds a part, and say so.
- *Every sentence was supported, and the answer was still misleading. How?* Grounding checks what is said, not what is left out. "Ama manages A and B" is true when there are four more. Completeness needs its own signal, and the one I trust is computed from the row numbers, not judged by a model.
- *How did you choose the thinking level?* I measured it: the same question and the same rows, several times at each level. Prompt rules hadn't fixed the missing rows, and a little thinking nearly did. Nearly is why the note is there too. It costs more, so only answers from tables use it.
