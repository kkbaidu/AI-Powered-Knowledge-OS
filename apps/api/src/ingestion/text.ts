import type { PassageRows } from "../tables/rows.js";

// A paragraph (or a heading) and where it came from.
export interface Block {
  text: string;
  section?: string; // "Authentication > OAuth"
  page?: number;
  rows?: PassageRows; // when it is part of a spreadsheet: the same rows, with exact values
  table?: TextTable; // when it is a table in a document: the same text, in its parts
}

// Its headings as written (Markdown's have the line of dashes under them), and a line a row.
export interface TextTable {
  head: string;
  rows: string[];
}

// One row of a table. An empty cell keeps its place: without it, the next value would read as
// the answer to the wrong heading. A row with only its first cell keeps a separator, so the
// table can still be shown as one.
export function tableLine(cells: string[]): string {
  const line = cells.join(" | ").replace(/[ |]+$/, "");
  return line.includes(" | ") ? line : `${line} | `;
}

// Postgres text cannot hold NUL, and PDFs do produce it. Tabs and newlines are kept.
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\ufeff]/g, "")
    .normalize("NFC");
}

// Collects paragraphs under their headings. A heading with no text of its own is dropped
// when a deeper one follows, since it is still part of that section's path.
export function createOutline() {
  const blocks: Block[] = [];
  let path: { level: number; title: string }[] = [];
  let pending = false;
  const section = () => path.map((h) => h.title).join(" > ");

  function flushHeading() {
    if (pending) blocks.push({ text: path.at(-1)!.title, section: section() });
    pending = false;
  }

  return {
    heading(level: number, title: string) {
      if (pending && level <= path.at(-1)!.level) flushHeading();
      path = [...path.filter((h) => h.level < level), { level, title }];
      pending = true;
    },
    paragraph(text: string) {
      if (!text.trim()) return;
      flushHeading();
      blocks.push(path.length > 0 ? { text, section: section() } : { text });
    },
    table(table: TextTable) {
      // No block for a heading straight above it: every part of the table carries its section.
      pending = false;
      blocks.push({ text: [table.head, ...table.rows].join("\n"), ...(path.length > 0 ? { section: section() } : {}), table });
    },
    finish(): Block[] {
      flushHeading();
      return blocks;
    },
  };
}
