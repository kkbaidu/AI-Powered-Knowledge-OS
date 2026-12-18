import { MAX_TEXT_LENGTH, UnprocessableFileError } from "./failure.js";
import { typedColumns, type PassageRows, type RawCell } from "../tables/rows.js";
import { cleanText, type Block } from "./text.js";

// Turns the rows of a sheet into passages that make sense alone (ADR-061). A row means
// nothing without its column headings, and search finds only some of a long table, so each
// passage repeats the headings, numbers its rows, and says which rows it holds out of how
// many: "Prices, rows 31–60 of 412".
export interface Cell extends RawCell {
  typed: boolean; // a number, a date or a yes/no: a value, so not a heading
}
export interface Row {
  number: number; // as the spreadsheet shows it, from 1
  cells: Map<number, Cell>; // by column, from 0; only the ones with something in them
}

const PASSAGE = 1_500; // characters; under the chunker's limit, so it never cuts a table
const MAX_HEADER = 600; // longer, and repeating it would leave no room for rows
const MAX_INTRO = 300;
const HEADER_WITHIN = 10; // rows from the top: a title and a note or two may come first

export function tableBlocks(name: string | null, rows: Row[]): Block[] {
  const last = rows.at(-1)?.number;
  if (last === undefined) return [];
  const columns = [...new Set(rows.flatMap((r) => [...r.cells.keys()]))].sort((a, b) => a - b);

  const at = rows.slice(0, HEADER_WITHIN).findIndex((r) => r.cells.size >= Math.max(2, columns.length / 2));
  const first = at >= 0 && looksLikeHeadings(rows[at]!) ? at : -1;
  let headings: Row | null = first >= 0 ? rows[first]! : null;
  // What stands above the table ("Price list 2027, in cedis") goes with every part of it.
  const intro = rows.slice(0, Math.max(first, 0)).map((r) => [...r.cells.values()].map((c) => tidy(c.text)).join(" ")).join("\n");

  // A second table lower on the sheet: a gap, then headings, then values.
  const startsTable = (i: number) => {
    const [above, row, next] = [rows[i - 1], rows[i]!, rows[i + 1]];
    return i > first + 1 && row.number > above!.number + 1 && row.cells.size >= 2 && looksLikeHeadings(row) && !!next && [...next.cells.values()].some((c) => c.typed);
  };
  const tableFrom = (start: number) => {
    let end = start;
    while (end < rows.length && !startsTable(end)) end++;
    return rows.slice(start, end);
  };

  const blocks: Block[] = [];
  let lines: string[] = [];
  let held: Row[] = []; // the rows in `lines`
  let exact = exactRows(name, headings, tableFrom(first + 1), columns);
  let size = 0;
  let total = 0;
  let from = rows[0]!.number; // the first passage covers the title and headings too
  let to = last;
  const flush = () => {
    if (lines.length === 0) return;
    const top = headings && !tooWide(headings, columns) ? line("Row", headings, columns) : headings ? "" : lettersLine(columns);
    const text = [intro.slice(0, MAX_INTRO), top, ...lines].filter(Boolean).join("\n");
    total += text.length;
    if (total > MAX_TEXT_LENGTH) throw new UnprocessableFileError("too_much_text");
    blocks.push({ text, section: `${name ? `${name}, rows` : "Rows"} ${from}–${to} of ${last}`, rows: exact(held) });
    lines = [];
    held = [];
    size = 0;
  };

  const budget = () => PASSAGE - Math.min(intro.length, MAX_INTRO) - (headings && !tooWide(headings, columns) ? line("Row", headings, columns).length : 0);
  let room = budget();
  for (let i = first + 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (startsTable(i)) {
      flush();
      headings = row;
      exact = exactRows(name, headings, tableFrom(i + 1), columns);
      from = row.number;
      room = budget();
      continue;
    }
    const written = headings && tooWide(headings, columns) ? labelled(row, headings) : line(String(row.number), row, columns);
    if (lines.length > 0 && size + written.length > room) {
      flush();
      from = row.number;
    }
    lines.push(written);
    held.push(row);
    size += written.length + 1;
    to = row.number;
    // Checked here too: one row of a very wide sheet can be long by itself.
    if (total + size > MAX_TEXT_LENGTH) throw new UnprocessableFileError("too_much_text");
  }
  // Headings with nothing under them are still worth finding.
  if (lines.length === 0 && blocks.length === 0) {
    const text = rows.map((r) => [...r.cells.values()].map((c) => tidy(c.text)).join(" | ")).join("\n");
    return [{ text, section: `${name ? `${name}, rows` : "Rows"} ${from}–${last} of ${last}` }];
  }
  flush();
  return blocks;
}

// The table's exact values, read a whole column at a time, then handed out by passage.
function exactRows(name: string | null, headings: Row | null, below: Row[], columns: number[]): (held: Row[]) => PassageRows {
  // Two columns with the same heading could not be told apart, so the second gets its letter.
  const names: string[] = [];
  for (const c of columns) {
    const heading = tidy(headings?.cells.get(c)?.text ?? "") || columnLetters(c);
    names.push(names.includes(heading) ? `${heading} (${columnLetters(c)})` : heading);
  }
  const typed = typedColumns(names, below.map((r) => columns.map((c) => cellOf(r, c))));
  const values = new Map(below.map((r, i) => [r, typed.values[i]!]));
  return (held) => ({
    table: `${name ?? ""}!${headings?.number ?? below[0]?.number ?? 0}`,
    sheet: name,
    columns: typed.columns,
    rows: held.map((r) => {
      const again = columns.flatMap((c, i) => (r.cells.get(c)?.repeated ? [i] : []));
      return { n: r.number, v: values.get(r)!, ...(again.length > 0 ? { again } : {}) };
    }),
  });
}
const cellOf = (row: Row, column: number): RawCell | undefined => {
  const cell = row.cells.get(column);
  return cell && { ...cell, text: tidy(cell.text) };
};

// Words, or the years and months that head a column of figures.
const looksLikeHeadings = (row: Row) =>
  [...row.cells.values()].every((c) => !c.typed || /^(?:19|20)\d\d(?:-\d\d-\d\d)?$/.test(c.text)) && [...row.cells.values()].some((c) => !c.typed);

const tooWide = (headings: Row, columns: number[]) => line("Row", headings, columns).length > MAX_HEADER;

// "12 | Accra |  | 900": an empty cell keeps its place, so values stay under their headings.
const line = (label: string, row: Row, columns: number[]) =>
  [label, ...columns.map((c) => tidy(row.cells.get(c)?.text ?? ""))].join(" | ").replace(/(?: \| ?)+$/, "");

const lettersLine = (columns: number[]) => ["Row", ...columns.map(columnLetters)].join(" | ");

// A wide table, such as a 40-column export: each value beside its own heading instead.
const labelled = (row: Row, headings: Row) =>
  `Row ${row.number}: ${[...row.cells].map(([c, cell]) => `${tidy(headings.cells.get(c)?.text ?? columnLetters(c))}: ${tidy(cell.text)}`).join("; ")}`;

// One line, and no separator inside a cell.
const tidy = (text: string) => cleanText(text).replace(/\s+/g, " ").trim().replace(/(^| )\|(?= |$)/g, "$1/");

export function columnLetters(index: number): string {
  let letters = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}
