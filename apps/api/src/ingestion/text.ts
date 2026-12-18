import type { PassageRows } from "../tables/rows.js";

// A paragraph (or a heading) and where it came from.
export interface Block {
  text: string;
  section?: string; // "Authentication > OAuth"
  page?: number;
  rows?: PassageRows; // when it is part of a spreadsheet: the same rows, with exact values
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
    finish(): Block[] {
      flushHeading();
      return blocks;
    },
  };
}
