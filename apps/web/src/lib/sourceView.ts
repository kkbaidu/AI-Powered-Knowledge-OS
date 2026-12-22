// Placing a cited passage in its document (ADR-040).

export interface Passage {
  id: string;
  position: number;
  section: string | null;
  page: number | null;
  content: string;
}

export interface OpenedSource {
  chunkId: string | null; // the cited passage; null when opened from the Documents page, at the start (ADR-073)
  citedIds: string[]; // every passage to mark: more than one when the document was read again since (ADR-064); none from the Documents page
  document: { id: string; name: string; mimeType: string; workspace: { id: string; name: string } };
  passages: Passage[];
}

/* ───────────── The reading view: DOCX, Markdown, text ───────────── */

export interface ReadingBlock {
  id: string;
  heading: string | null; // the section, when it changes from the block before
  segments: { text: string; cited: boolean }[];
  table?: { columns: string[]; rows: { cells: string[]; cited: boolean }[] }; // in place of the segments
}

export interface TextTable {
  columns: string[];
  rows: { cells: string[] }[];
}

const isRule = (line: string) => line.includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(line);
const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replaceAll("\\|", "|"));

// A passage that is part of a document's table (the API's ingestion/chunk.ts): its headings,
// Markdown's line of dashes, then a line for each row. Null for anything else. A Word table
// has no line of dashes, so there every line must have a separator.
export function parseTextTable(content: string): TextTable | null {
  const lines = content.split("\n");
  const ruled = lines.length > 2 && lines[0]!.includes("|") && isRule(lines[1]!);
  if (!ruled && !(lines.length > 1 && lines.every((l) => l.includes(" | ")))) return null;
  const columns = cellsOf(lines[0]!);
  const rows = lines.slice(ruled ? 2 : 1).map((l) => ({ cells: cellsOf(l) }));
  while (columns.length < Math.max(...rows.map((r) => r.cells.length))) columns.push("");
  return { columns, rows };
}

const SEPARATOR = "\n\n";

// A chunk starts with the last few sentences of the one before (the API repeats them so a
// sentence on the boundary keeps its context). Read in order, that would print them twice,
// so each block shows only what is new. The cited passage stays whole: its repeated start
// is marked at the end of the block before it.
export function readingBlocks(passages: Passage[], ...citedIds: string[]): ReadingBlock[] {
  const blocks: ReadingBlock[] = [];
  passages.forEach((passage, i) => {
    const before = passages[i - 1];
    const repeated = before && before.section === passage.section ? repeatedStart(before.content, passage.content) : 0;
    const heading = passage.section && passage.section !== before?.section ? passage.section : null;
    const cited = citedIds.includes(passage.id);
    const table = parseTextTable(passage.content);
    if (table) {
      const rows = table.rows.map((r) => ({ ...r, cited }));
      const above = blocks.at(-1)?.table;
      // The next part of the same table repeats its headings: printed once.
      if (above && before?.section === passage.section && before.content.split("\n", 1)[0] === passage.content.split("\n", 1)[0]) above.rows.push(...rows);
      else blocks.push({ id: passage.id, heading, segments: [], table: { ...table, rows } });
      return;
    }
    const own = passage.content.slice(repeated);
    // A passage that is only its heading (a title slide) shows as the heading alone, unless
    // it's the cited one: then its words stay, so there's something to mark.
    const text = !cited && heading && own.trim() === heading.split(" > ").at(-1)?.trim() ? "" : withoutHeading(own, heading);
    const previous = blocks.at(-1);
    if (cited && repeated > 0 && previous && !previous.table) {
      // The repeat, minus its separator, is the tail of the block before: mark it there.
      const tail = passage.content.slice(0, repeated - SEPARATOR.length);
      const last = previous.segments.pop()!;
      previous.segments.push({ ...last, text: last.text.slice(0, last.text.length - tail.length) }, { text: tail, cited: true });
    }
    blocks.push({
      id: passage.id,
      heading,
      segments: [{ text, cited }],
    });
  });
  return blocks;
}

// The extracted text starts a section with its title, which the view already shows as a
// heading: printed again, it would read twice and be marked as part of the passage.
function withoutHeading(text: string, heading: string | null): string {
  const title = heading?.split(" > ").at(-1)?.trim();
  if (!title || !text.startsWith(title)) return text;
  const rest = text.slice(title.length);
  return /^\s*\n/.test(rest) ? rest.replace(/^\s+/, "") : text;
}

// How many characters at the start of `next` repeat the end of `previous` (with the
// separator after them), or 0.
function repeatedStart(previous: string, next: string): number {
  const cut = next.indexOf(SEPARATOR);
  if (cut <= 0) return 0;
  return previous.endsWith(next.slice(0, cut)) ? cut + SEPARATOR.length : 0;
}

/* ───────────── The PDF page: which text pieces to mark ───────────── */

// Letters and digits only, lower case: the extracted text and pdf.js's text pieces differ
// in spaces, line breaks, hyphenation and punctuation, never in the words.
const KEEP = /[\p{L}\p{N}]/u;

function normalize(text: string): string {
  let out = "";
  for (const ch of text.normalize("NFKD").toLowerCase()) if (KEEP.test(ch)) out += ch;
  return out;
}

const PROBE = 48; // enough characters to be unique on a page
// Shorter for a passage carried over: the page may hold only its last line or two.
const CARRIED_PROBE = 24;

// The indexes of the page's text pieces that hold the cited passage. Finds where the
// passage starts on this page, or, on the next page, where it carries on from the page
// before. Empty when the passage isn't on this page.
export function markedItems(items: string[], passage: string): Set<number> {
  const table = parseTextTable(passage);
  if (table) return markedRows(items, table);
  let page = "";
  const owner: number[] = [];
  items.forEach((item, i) => {
    const text = normalize(item);
    page += text;
    for (let k = 0; k < text.length; k++) owner.push(i);
  });
  const cited = normalize(passage);
  const marked = new Set<number>();
  if (!cited || !page) return marked;

  const probe = Math.min(PROBE, cited.length);
  let from = page.indexOf(cited.slice(0, probe));
  let length = cited.length;
  if (from < 0) {
    // Carried over from the page before: this page starts somewhere inside the passage.
    const into = cited.indexOf(page.slice(0, Math.min(CARRIED_PROBE, cited.length)));
    if (into <= 0) return marked;
    from = 0;
    length = cited.length - into;
  }
  const to = Math.min(from + length, page.length);
  for (let k = from; k < to; k++) marked.add(owner[k]!);
  return marked;
}

// A passage of a table repeats its headings, which may be pages away, so each row is looked
// for by itself. The page draws a row as pieces of its text, not always in the order of its
// cells: the pieces that follow one another and are all part of the row are the row.
function markedRows(items: string[], table: TextTable): Set<number> {
  const page = items.map(normalize);
  const marked = new Set<number>();
  let next = 0;
  // Its first words first: the row above may end with the same cell as this one.
  const mark = (cells: string[]) => {
    const row = normalize(cells.join(""));
    if (row && !markFrom(row, (piece) => row.startsWith(piece))) markFrom(row, (piece) => row.includes(piece));
  };
  const markFrom = (row: string, starts: (piece: string) => boolean): boolean => {
    for (let start = next; start < page.length; start++) {
      if (!page[start] || !starts(page[start]!)) continue;
      let length = 0;
      let end = start;
      while (end < page.length && length < row.length && row.includes(page[end]!)) length += page[end++]!.length;
      if (length < row.length * 0.9 || length > row.length) continue;
      for (let i = start; i < end; i++) if (page[i]) marked.add(i);
      next = end;
      return true;
    }
    return false;
  };
  mark(table.columns);
  for (const { cells } of table.rows) mark(cells);
  return marked;
}
