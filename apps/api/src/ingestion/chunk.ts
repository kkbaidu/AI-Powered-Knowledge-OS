import type { PassageRows } from "../tables/rows.js";
import type { Block, TextTable } from "./text.js";

export interface Chunk {
  content: string;
  section: string | null;
  page: number | null;
  rows?: PassageRows;
  // For part of a table: each row under the table's headings. These are embedded in place of
  // the content, so a question about one row finds it among the others (ADR-063).
  rowTexts?: string[];
}

// In characters. About 500 tokens of English. Languages such as Chinese use roughly one
// token per character, and 2,000 still fits the 2,048-token input of Gemini's embedding model.
export const MAX_CHUNK = 2_000;
// Repeated from the previous chunk, so a sentence on the boundary keeps its context.
export const OVERLAP = 200;
const SEPARATOR = "\n\n";
// A table is cut between its rows, into passages that each repeat its headings. Enough rows
// to compare or list, with room for a long one.
const TABLE_PASSAGE = 1_500;
const MAX_HEAD = 600; // longer, and repeating it would leave no room for rows
// Each row costs a vector, so only this many per document get one. Past that, a vector for
// each passage, as for any other text.
export const MAX_ROW_VECTORS = 500;
const MAX_PIECE = MAX_CHUNK - OVERLAP - SEPARATOR.length;

// Fills each chunk with whole paragraphs. A chunk never spans two sections, because one
// piece of text about two subjects matches neither of them well.
export function chunkBlocks(blocks: Block[]): Chunk[] {
  const chunks: Chunk[] = [];
  let rowVectors = 0;
  let afterTable = false; // what follows a table is a passage of its own, without overlap

  for (const block of blocks) {
    const section = block.section ?? null;
    const parts = block.table && tableParts(block.table);
    if (parts) {
      for (const rows of parts) {
        const rowTexts = rows.map((row) => `${block.table!.head}\n${row}`);
        rowVectors += rows.length;
        chunks.push({
          content: [block.table!.head, ...rows].join("\n"),
          section,
          page: block.page ?? null,
          ...(rowVectors <= MAX_ROW_VECTORS ? { rowTexts } : {}),
        });
      }
      afterTable = true;
      continue;
    }
    for (const [i, piece] of splitText(block.text).entries()) {
      const last = afterTable ? undefined : chunks.at(-1);
      afterTable = false;
      const current = last?.section === section ? last : undefined;
      if (current && current.content.length + SEPARATOR.length + piece.length <= MAX_CHUNK) {
        current.content += SEPARATOR + piece;
        continue;
      }
      const overlap = current ? tail(current.content) : "";
      chunks.push({
        content: overlap ? overlap + SEPARATOR + piece : piece,
        section,
        page: block.page ?? null,
        // Once, if a very long row had to be cut: counted twice, it would be added twice.
        ...(block.rows && i === 0 ? { rows: block.rows } : {}),
      });
    }
  }
  return chunks;
}

// Rows in groups that fit a passage. Null when the headings, or one row, are too long for
// that: then the table is read like any other text.
function tableParts({ head, rows }: TextTable): string[][] | null {
  const longest = Math.max(...rows.map((r) => r.length));
  if (head.length > MAX_HEAD || head.length + longest >= MAX_CHUNK) return null;
  const parts: string[][] = [];
  let size = Infinity;
  for (const row of rows) {
    if (size + row.length > TABLE_PASSAGE) {
      parts.push([]);
      size = head.length;
    }
    parts.at(-1)!.push(row);
    size += row.length + 1;
  }
  return parts;
}

// Cuts long text at the best place available: the end of a sentence, then a line, then a
// word, and only then in the middle of one.
function splitText(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > MAX_PIECE) {
    const size = cutPoint(text.slice(start, start + MAX_PIECE));
    pieces.push(text.slice(start, start + size));
    start += size;
  }
  pieces.push(text.slice(start));
  return pieces.map((p) => p.trimEnd()).filter((p) => p.trim().length > 0);
}

function cutPoint(window: string): number {
  // Not in the first half, or one early full stop would leave a tiny piece.
  const half = window.length / 2;
  for (const boundary of [/[.!?]\s|[。！？]/g, /\n/g, /\s/g]) {
    const last = [...window.matchAll(boundary)].at(-1);
    if (last && last.index >= half) return last.index + last[0].length;
  }
  return splitsCharacter(window, window.length) ? window.length - 1 : window.length;
}

function tail(text: string): string {
  let start = Math.max(0, text.length - OVERLAP);
  const space = text.slice(start).search(/\s/);
  if (start > 0 && space >= 0) start += space;
  else if (splitsCharacter(text, start)) start += 1;
  return text.slice(start).trim();
}

// Emoji and some other characters take two positions in a JavaScript string.
function splitsCharacter(text: string, index: number): boolean {
  return index > 0 && /[\ud800-\udbff]/.test(text[index - 1]!);
}
