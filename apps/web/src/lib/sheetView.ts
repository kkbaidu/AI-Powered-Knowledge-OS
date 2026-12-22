import { isSheetName } from "./documents";
import type { Passage } from "./sourceView";

// A spreadsheet's passage is written as lines (the API's ingestion/table.ts):
//   Price list 2027              what stands above the table, if anything
//   Row | Item | Cost            the headings, repeated in every passage
//   31 | Tea | $3.00             a row, by its number in the sheet
// Here they become a table again.
export interface SheetRow {
  number: number;
  cells: string[];
}
export interface SheetPart {
  intro: string;
  columns: string[];
  rows: SheetRow[];
}

// Null when it isn't a whole table, such as a very wide sheet's rows ("Row 2: City: Accra; …"),
// which is shown as text.
export function parseSheetPassage(content: string): SheetPart | null {
  const lines = content.split("\n");
  const head = lines.findIndex((l) => l.startsWith("Row | "));
  if (head < 0) return null;
  const columns = lines[head]!.split(" | ").slice(1);
  const rows: SheetRow[] = [];
  for (const line of lines.slice(head + 1)) {
    const [number, ...cells] = line.split(" | ");
    if (!/^\d+$/.test(number!)) return null;
    while (columns.length < cells.length) columns.push(""); // values past the last heading
    rows.push({ number: Number(number), cells });
  }
  return { intro: lines.slice(0, head).join("\n"), columns, rows };
}

// Whether a source holds only some of a long table's rows. Then an answer that lists or
// compares rows may have missed others, however well each sentence is backed.
export function isPartOfTable(source: { document: { name: string }; section: string | null } | null): boolean {
  const rows = source && isSheetName(source.document.name) ? /\brows (\d+)–(\d+) of (\d+)$/i.exec(source.section ?? "") : null;
  return rows !== null && !(rows[1] === "1" && rows[2] === rows[3]);
}

export interface SheetBlock {
  id: string;
  sheet: string | null; // its name, where it changes
  cited: boolean; // for text; a table marks its rows
  text: string | null;
  intro: string;
  columns: string[];
  rows: (SheetRow & { cited: boolean })[];
}

const sheetName = (section: string | null) => (section ?? "").replace(/(?:, rows|^Rows) \d+–\d+ of \d+$/, "");

// Passages in order, joined back into the tables they were cut from.
export function sheetBlocks(passages: Passage[], citedId: string | null): SheetBlock[] {
  const blocks: SheetBlock[] = [];
  let sheet: string | null = null;
  for (const passage of passages) {
    const cited = passage.id === citedId;
    const part = parseSheetPassage(passage.content);
    const name = sheetName(passage.section);
    const rows = (part?.rows ?? []).map((r) => ({ ...r, cited }));
    const last = blocks.at(-1);
    if (part && last && name === sheet && last.text === null && last.intro === part.intro && sameHeadings(last.columns, part.columns)) {
      last.rows.push(...rows);
      if (part.columns.length > last.columns.length) last.columns = part.columns;
      continue;
    }
    blocks.push({
      id: passage.id,
      sheet: name && name !== sheet ? name : null,
      cited,
      text: part ? null : passage.content,
      intro: part?.intro ?? "",
      columns: part?.columns ?? [],
      rows,
    });
    sheet = name;
  }
  return blocks;
}

const sameHeadings = (a: string[], b: string[]) => Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? "") === (b[i] ?? "")).every(Boolean);

const SHORT = 24;
const AMOUNT = /^[-+]?(?:[A-Z]{2,3}\s|[A-Z]{0,3}\p{Sc}\s?)?-?\d[\d.,]*\s?(?:%|\p{Sc})?$/u;

// Columns of figures line up on the right, as in the sheet itself. Short values, such as
// dates and names, stay on one line: the table scrolls sideways instead.
export const columnStyles = (part: Pick<SheetPart, "columns" | "rows">): ("number" | "short" | undefined)[] =>
  part.columns.map((_, i) => {
    const filled = part.rows.map((r) => r.cells[i]).filter(Boolean) as string[];
    if (filled.length > 0 && filled.every((c) => AMOUNT.test(c))) return "number";
    return filled.every((c) => c.length <= SHORT) ? "short" : undefined;
  });
