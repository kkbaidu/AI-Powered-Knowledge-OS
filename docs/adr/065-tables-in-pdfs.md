# ADR-065: Tables in PDFs

- Status: accepted
- Builds on: [ADR-011](011-document-processing.md), [ADR-063](063-finding-one-row-of-a-table.md), [ADR-064](064-reading-documents-again.md)

## Context

Many policies and handbooks are PDFs. ADR-063 made one row of a table findable, but only where
Atlas knows what the rows are. In a PDF it didn't: a table came out as a run of words, with
nothing to say which number belonged to which heading.

A PDF has no rows or columns, only pieces of text at positions. Some files also carry tags,
added for screen readers, that do say "this is a table, this is a row". Many files have none.

## Decision

1. **Read the tags first.** When a page marks its tables, take the rows and cells from there.
2. **Otherwise work it out from positions.** Columns are empty strips that run down several
   lines. Rows come from the order the file draws its text in: going back to an earlier column
   means a new row, however the text is wrapped.
3. **When in doubt, leave it as text.** A table cut wrongly puts a value under the wrong
   heading, and the answer would cite it with confidence. Plain text is what we had before.
4. **Carry a table over the page.** Its rows on the next page keep the headings from the first,
   and a row split by the page break is joined again.
5. **Reuse everything after that.** The tables go through the same cutting and search as ones
   from Word. PDFs move to reader version 2, so those already in Atlas are offered **Read again**.

| Decision | Why | Cost |
|---|---|---|
| Our own rules, not a vision model | Free, the same result every time, and no page leaves the server | Misses layouts that a model would read |
| Not a Python table library | It would add a second language and runtime to the image for one step | We maintain about 500 lines |
| Refuse rather than guess | A missed table is no worse than before; a wrong one is | About one untagged table in five stays text |
| Don't use the drawn lines | Many tables have none, and the text alone was enough to test | Some boxed tables are missed that their lines would give away |

The document viewer had to change too. It looked for a cited passage as one run of text, but a
table's headings may be pages away and its cells are drawn line by line. It now marks each row
by itself.

## Results

Measured on PDFs made for this, with known contents. Each random set has 150 tables and 100
pages without one (prose in columns, lists, forms, addresses). Five sets were used while
working on the rules; the last was made afterwards and measured once.

| | Rows right | Rows wrong | Tables found where there are none |
|---|---|---|---|
| Tagged, five sets | 6,220 of 6,233 | 6 | 0 |
| Tagged, unseen set | 1,141 of 1,141 | 0 | 0 |
| No tags, five sets | 5,044 of 6,233 (81%) | 47 | 0 |
| No tags, unseen set | 855 of 1,141 (75%) | 9 | 0 |

- So without tags, about 1 in 100 of the rows it reads is wrong. Most are two rows read as one,
  or a long cell cut short at the end of a page.
- Pages without a table give exactly the same text as before, on all 286 compared.
- One real PDF, a page of database diagrams, was first read as two tables. That led to a rule:
  a heading is not also a value in its own column.
- Tried in the browser with made-up vectors: wrapped cells, a table carried to page 3, and
  plain text are all shown and marked correctly.

## Known limitations

- The test PDFs come from Chrome and macOS. Files from Word, InDesign or LaTeX may be laid out
  in ways these rules haven't met.
- Still read as text when there are no tags: headings that span several columns, columns that
  almost touch, tables of two rows, and tables without headings.
- Tables in scanned pages are read by the model ([ADR-048](048-scanned-pdfs.md)), not by this.
- Reading a PDF again pays for its scanned pages again.
- No search or written answer has been measured with the real models on these tables yet.

## Interview notes

- **How do you find a table in a file that has no tables?** Look for empty strips that run down
  the page, then use drawing order to tell the rows apart. Position alone can't separate a
  wrapped line from a new row.
- **How is that different from two columns of prose?** The layout looks the same, but prose is
  drawn one column at a time and a table row by row.
- **Why accept missing one table in five?** The two mistakes don't cost the same. A missed table
  is still searchable text. A wrong one gives a wrong answer with a citation that looks right.
- **What did random tests find that hand-made ones didn't?** Joined letters. Chrome draws "ffi"
  as one shape under a tag of its own, so any table containing "office" was thrown away. No
  hand-made example had shown it.
