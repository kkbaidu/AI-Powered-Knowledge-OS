import type { getDocumentProxy } from "unpdf";
import { cleanText, tableLine, type Block, type TextTable } from "./text.js";

// Finds the tables on a PDF page (ADR-065). A PDF is words at positions, so a table is read
// from the file's own tags when it has them, and otherwise from where the words stand.
// Anything doubtful stays plain text: a table cut wrongly puts a value under the wrong
// heading, which is worse than having no columns at all.

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof getDocumentProxy>>["getPage"]>>;

/** A piece of text as the PDF draws it, in drawing order. */
export interface Piece {
  str: string;
  x: number;
  y: number; // from the bottom of the page
  width: number;
  size: number; // of its font
  eol: boolean;
}

type Extent = [left: number, right: number] | null; // null: nothing in it

interface Found {
  from: number; // its first and last piece
  to: number;
  rows: string[][];
  headed: boolean; // the file says its first row holds headings
  columns: Extent[]; // where each column's text stands
}

/** The end of the page before, if it was a table: this page may carry it on. */
export interface Carried {
  block: Block;
  table: TextTable;
  last: string[]; // the cells of its last row
  columns: Extent[];
  top: string; // how its page begins: a running header begins the next one the same way
}

// A dense page has about a thousand. Looking for tables among far more takes far longer, and
// only a file made to be slow has them.
const MAX_PIECES = 10_000;

const visible = (p: Piece) => p.str.trim() !== "";
const tidy = (text: string) => cleanText(text).replace(/\s+/g, " ").trim().replace(/(^| )\|(?= |$)/g, "$1/");

export async function readPage(page: Page, number: number, before: Carried | null): Promise<{ blocks: Block[]; carried: Carried | null }> {
  const content = await page.getTextContent({ includeMarkedContent: true });
  const pieces: Piece[] = [];
  const owners: (string | undefined)[] = []; // the tagged content each piece is in
  const open: (string | null | undefined)[] = []; // joined letters (ffi) are tagged again, with no id
  for (const item of content.items) {
    if ("str" in item) {
      const [, , c, d, x, y] = item.transform as number[];
      pieces.push({ str: item.str, x: x!, y: y!, width: item.width, size: Math.hypot(c!, d!), eol: item.hasEOL });
      owners.push([...open].reverse().find((id) => id) ?? undefined);
    } else if (item.type === "endMarkedContent") open.pop();
    else open.push(item.id);
  }
  if (pieces.length > MAX_PIECES) return pageBlocks(pieces, [], number, null);
  const tree = (await page.getStructTree().catch(() => null)) as TagNode | null; // broken tags: no tags
  return pageBlocks(pieces, taggedTables(tree, pieces, owners) ?? placedTables(pieces, before), number, before);
}

// The page's text in its own order, with each table as a block of its own.
export function pageBlocks(pieces: Piece[], tables: Found[], page: number, before: Carried | null): { blocks: Block[]; carried: Carried | null } {
  const blocks: Block[] = [];
  let carried: Carried | null = null;
  let at = 0;
  const textOf = (own: Piece[]) => cleanText(own.map((p) => p.str + (p.eol ? "\n" : "")).join("")).trim();
  const textTo = (end: number) => {
    const text = textOf(pieces.slice(at, end));
    if (text) blocks.push({ text, page });
    return text.length;
  };
  const top = plain(textOf(pieces)).slice(0, MARGIN_TEXT);
  for (const [i, found] of tables.entries()) {
    const above = plain(textOf(pieces.slice(at, found.from)));
    const follows = i === 0 && before !== null && above.length <= MARGIN_TEXT;
    const running = above === "" || (before?.top.startsWith(above) ?? false);
    const continues = follows && isContinued(found, before, running);
    // No headings of its own, and not clearly the rest of the last table: better as text.
    if (follows && running && !continues && !found.headed) continue;
    textTo(found.from);
    at = found.to + 1;
    // A row that began on the page before: its first cell is there, the rest of it here.
    const [first, ...others] = found.rows;
    const rest = first!.filter(Boolean);
    if (continues && (!first![0] || rest.every(startsLow)) && before.last[0] && first!.every((c, k) => !c || before.last[k])) {
      const whole = before.last.map((c, k) => [c, first![k]].filter(Boolean).join(" "));
      before.table.rows[before.table.rows.length - 1] = tableLine(whole);
      before.block.text = [before.table.head, ...before.table.rows].join("\n");
      if (others.length === 0) {
        carried = { ...before, last: whole, top };
        continue;
      }
      found.rows = others;
    }
    const lines = found.rows.map(tableLine);
    const head = continues ? before.table.head : lines[0]!;
    const rows = continues && lines[0] !== head ? lines : lines.slice(1);
    if (rows.length === 0) continue;
    const table: TextTable = { head, rows };
    const block: Block = { text: [head, ...rows].join("\n"), page, table };
    blocks.push(block);
    carried = { block, table, last: found.rows.at(-1)!, columns: found.columns, top };
  }
  if (textTo(pieces.length) > MARGIN_TEXT) carried = null; // the table ended before the page did
  return { blocks, carried };
}

// A page's header or footer may stand between the two halves of a table, but no more.
const MARGIN_TEXT = 120;

function isContinued(found: Found, before: Carried, running: boolean): boolean {
  if (!sameColumns(found.columns, before.columns)) return false;
  if (tableLine(found.rows[0]!) === before.table.head) return true;
  // With a title of its own above it, and words in its first row, it's another table.
  return !found.headed && (running || !looksLikeHeadings(found.rows[0]!));
}
const sameColumns = (a: Extent[], b: Extent[]) =>
  a.length === b.length && a.every((x, i) => !x || !b[i] || Math.min(x[1], b[i][1]) - Math.max(x[0], b[i][0]) > 0);
const plain = (text: string) => text.replace(/[\d\s]+/g, " ").trim(); // page numbers change

/* ───────────── From tags ───────────── */

export interface TagNode {
  role?: string;
  type?: string;
  id?: string;
  colSpan?: number;
  rowSpan?: number;
  children?: TagNode[];
}

const MAX_SPAN = 100;

// Null when the page marks no table at all. The tags can be missing or wrong, so each table
// must look like data, and must be text the page draws in one go.
export function taggedTables(tree: TagNode | null, pieces: Piece[], owners: (string | undefined)[]): Found[] | null {
  const nodes = tree ? descendants(tree, "Table") : [];
  if (nodes.length === 0) return null;
  const textOf = new Map<string, string>();
  const piecesOf = new Map<string, Piece[]>();
  pieces.forEach((p, i) => {
    const id = owners[i];
    if (!id) return;
    textOf.set(id, (textOf.get(id) ?? "") + p.str + (p.eol && !endsInHyphen(p.str) ? " " : ""));
    if (!visible(p)) return;
    const own = piecesOf.get(id);
    if (own) own.push(p);
    else piecesOf.set(id, [p]);
  });
  const extent = (own: Piece[]): [number, number] | null =>
    own.length > 0 ? [Math.min(...own.map((p) => p.x)), Math.max(...own.map((p) => p.x + p.width))] : null;

  const tables: Found[] = [];
  for (const node of nodes) {
    const rows: { cells: string[]; at: ([number, number] | null)[]; spans: boolean }[] = [];
    const ids = new Set<string>();
    let headed = false;
    let layout = false;
    const reaching: { text: string; left: number }[] = []; // cells that cover rows below too
    for (const tr of descendants(node, "TR")) {
      const row: string[] = [];
      const at: ([number, number] | null)[] = [];
      let spans = false;
      let heading = false;
      const cover = () => {
        for (let over = reaching[row.length]; over && over.left > 0; over = reaching[row.length]) {
          over.left--;
          row.push(over.text);
          at.push(null);
          spans = true;
        }
      };
      for (const cell of (tr.children ?? []).filter((c) => c.role === "TD" || c.role === "TH")) {
        cover();
        const own = contents(cell);
        own.forEach((id) => ids.add(id));
        if (cell.role === "TH") heading = true;
        if (["H", "H1", "H2", "H3", "Table"].some((role) => descendants(cell, role).length > 0)) layout = true;
        const text = tidy(own.map((id) => textOf.get(id) ?? "").join(" "));
        const down = Math.min(cell.rowSpan ?? 1, MAX_SPAN);
        if (down > 1 || (cell.colSpan ?? 1) > 1) spans = true;
        for (let i = 0; i < Math.min(cell.colSpan ?? 1, MAX_SPAN); i++) {
          if (down > 1) reaching[row.length] = { text: i === 0 ? text : "", left: down - 1 };
          row.push(i === 0 ? text : "");
          at.push(i === 0 ? extent(own.flatMap((id) => piecesOf.get(id) ?? [])) : null);
        }
      }
      cover();
      if (!row.some(Boolean)) continue;
      if (rows.length === 0) headed = heading;
      rows.push({ cells: row, at, spans });
    }
    const aligned = alignRows(rows);
    const inside = pieces.flatMap((p, i) => (visible(p) && owners[i] && ids.has(owners[i]) ? [i] : []));
    const [from, to] = [inside[0], inside.at(-1)];
    if (from === undefined || to === undefined || layout || !aligned || aligned.rows.every((r) => r.filter(Boolean).length < 2)) continue;
    // Other text in between would be lost, or end up beside the wrong row.
    if (inside.length !== pieces.slice(from, to + 1).filter(visible).length) continue;
    const cells = aligned.rows.flat();
    if (cells.filter((c) => c.length > LAYOUT_CELL).length > cells.length / 2) continue;
    tables.push({ from, to, rows: aligned.rows, headed, columns: aligned.columns });
  }
  return tables.sort((a, b) => a.from - b.from);
}
const LAYOUT_CELL = 300; // characters: half the cells this long is a page laid out with a table

// Some writers leave empty cells out of the tags, so a short row doesn't say which cell is
// missing. Where its text stands does. Null when that isn't clear either.
function alignRows(rows: { cells: string[]; at: ([number, number] | null)[]; spans: boolean }[]): { rows: string[][]; columns: Extent[] } | null {
  const width = Math.max(0, ...rows.map((r) => r.cells.length));
  const columns = Array.from({ length: width }, (_, c): Extent => {
    const own = rows.filter((r) => r.cells.length === width && !r.spans).flatMap((r) => (r.at[c] ? [r.at[c]] : []));
    return own.length > 0 ? [Math.min(...own.map(([left]) => left)), Math.max(...own.map(([, right]) => right))] : null;
  });
  const aligned: string[][] = [];
  for (const { cells, at, spans } of rows) {
    if (cells.length === width || spans) {
      aligned.push([...cells, ...Array<string>(width - cells.length).fill("")]);
      continue;
    }
    const row = Array<string>(width).fill("");
    let last = -1;
    for (const [i, cell] of cells.entries()) {
      const [left, right] = at[i] ?? [0, 0];
      if (!cell) continue;
      const over = columns.map((c) => (c ? Math.min(c[1], right) - Math.max(c[0], left) : -1));
      const best = over.indexOf(Math.max(...over));
      if (best <= last || !(over[best]! > 0)) return null;
      row[best] = cell;
      last = best;
    }
    aligned.push(row);
  }
  return { rows: aligned, columns };
}

// The nodes with this role, not looking inside the ones found: a table within a cell is
// part of that cell.
function descendants(node: TagNode, role: string): TagNode[] {
  const found: TagNode[] = [];
  const todo = [...(node.children ?? [])].reverse();
  for (let next = todo.pop(); next; next = todo.pop()) {
    if (next.role === role) found.push(next);
    else todo.push(...[...(next.children ?? [])].reverse());
  }
  return found;
}

function contents(node: TagNode): string[] {
  const ids: string[] = [];
  const todo = [node];
  for (let next = todo.pop(); next; next = todo.pop()) {
    if (next.type === "content" && next.id) ids.push(next.id);
    todo.push(...[...(next.children ?? [])].reverse());
  }
  return ids;
}

/* ───────────── From positions ───────────── */

interface Segment {
  left: number;
  right: number;
  pieces: number[];
}
interface Line {
  y: number;
  size: number;
  segments: Segment[]; // pieces that stand together, left to right
}
type Gap = [left: number, right: number];

const COLUMN_GAP = 0.65; // of the font size. A space is about 0.3
const FARTHEST_ROW = 4; // of the font size, between the baselines of two rows
const MIN_ROWS = 3; // with the headings

export function placedTables(pieces: Piece[], before: Carried | null = null): Found[] {
  const lines = toLines(pieces);
  const tables: Found[] = [];
  for (let i = 0; i < lines.length; ) {
    const { end, gaps } = region(lines, i);
    const found = end - i >= 2 && gaps.length > 0 ? readRegion(lines, i, end, gaps, pieces, tables.length === 0 ? before : null) : null;
    if (found && (tables.at(-1)?.to ?? -1) < found.from) {
      tables.push(found);
      i = end;
    } else i++;
  }
  return tables;
}

function toLines(pieces: Piece[]): Line[] {
  const order = pieces.flatMap((p, i) => (visible(p) ? [i] : [])).sort((a, b) => pieces[b]!.y - pieces[a]!.y || pieces[a]!.x - pieces[b]!.x);
  const lines: { y: number; size: number; pieces: number[] }[] = [];
  for (const i of order) {
    const piece = pieces[i]!;
    const line = lines.at(-1);
    if (line && line.y - piece.y < 0.35 * Math.min(line.size, piece.size)) {
      line.pieces.push(i);
      line.size = Math.max(line.size, piece.size);
    } else lines.push({ y: piece.y, size: piece.size, pieces: [i] });
  }
  return lines.map(({ y, size, pieces: own }) => {
    const segments: Segment[] = [];
    for (const i of own.sort((a, b) => pieces[a]!.x - pieces[b]!.x)) {
      const { x, width } = pieces[i]!;
      const last = segments.at(-1);
      if (last && x - last.right < COLUMN_GAP * size) {
        last.right = Math.max(last.right, x + width);
        last.pieces.push(i);
      } else segments.push({ left: x, right: x + width, pieces: [i] });
    }
    return { y, size, segments };
  });
}

// From this line down, for as long as the same empty strips run between the columns.
function region(lines: Line[], start: number): { end: number; gaps: Gap[] } {
  const first = lines[start]!;
  let gaps = gapsOf(first);
  let end = start + 1;
  while (end < lines.length && gaps.length > 0) {
    const line = lines[end]!;
    if (lines[end - 1]!.y - line.y > FARTHEST_ROW * Math.max(line.size, lines[end - 1]!.size)) break;
    const left = narrowed(gaps, line);
    // A line across the columns is text, or a title within the table: the table ends there.
    if (left.length < gaps.length) break;
    // More columns than the lines above have: another table, or headings over several columns.
    if (line.segments.some((s, i) => i > 0 && columnAt(s, left) === columnAt(line.segments[i - 1]!, left))) break;
    gaps = left;
    end++;
  }
  return { end, gaps };
}

const columnAt = (s: Segment, gaps: Gap[]) => gaps.filter(([, right]) => s.left >= right - 0.01).length;
const gapsOf = (line: Line): Gap[] => line.segments.slice(1).map((s, i) => [line.segments[i]!.right, s.left]);

function narrowed(gaps: Gap[], line: Line): Gap[] {
  const left: Gap[] = [];
  for (const [from, to] of gaps) {
    let best: Gap = [from, to];
    for (const s of line.segments) {
      if (s.right <= best[0] || s.left >= best[1]) continue;
      // What is left of the strip on the wider side of this text.
      best = s.left - best[0] >= best[1] - s.right ? [best[0], s.left] : [s.right, best[1]];
    }
    if (best[1] - best[0] >= COLUMN_GAP * 0.8 * line.size) left.push(best);
  }
  return left;
}

function readRegion(lines: Line[], start: number, end: number, gaps: Gap[], pieces: Piece[], before: Carried | null): Found | null {
  const own = lines.slice(start, end);
  const columnOf = (s: Segment) => columnAt(s, gaps);
  // Text right under the table reads as a last row with only its first cell.
  while (own.length > 1 && own.at(-1)!.segments.length === 1 && columnOf(own.at(-1)!.segments[0]!) === 0) own.pop();
  // A line right above that is also in columns, but other ones: headings over several
  // columns. Without them the rows would be read under the wrong headings.
  const above = lines[start - 1];
  // Or one that stands in a later column: the end of a row, so this starts inside a table.
  if (above && (above.segments.length > 1 || above.segments[0]!.left >= gaps[0]![1]) && above.y - own[0]!.y <= FARTHEST_ROW * own[0]!.size) return null;

  const cells = drawnRows(pieces, own, columnOf, gaps.length + 1) ?? spacedRows(own, columnOf, gaps.length + 1);
  if (!cells || cells === "unclear") return null;
  const text = (own: number[]) => tidy(own.map((i, k) => (k > 0 ? between(pieces, own[k - 1]!, i) : "") + pieces[i]!.str).join(""));
  const rows = cells.map((row) => row.map(text));

  const columns = cells[0]!.map((_, c): Extent => {
    const all = cells.flatMap((row) => row[c]!.map((i) => pieces[i]!));
    return all.length > 0 ? [Math.min(...all.map((p) => p.x)), Math.max(...all.map((p) => p.x + p.width))] : null;
  });
  // A heading isn't also a value in its own column: then the first row is just a row.
  const headed = looksLikeHeadings(rows[0]!) && rows[0]!.every((h, c) => !h || rows.slice(1).every((r) => r[c] !== h));
  const continues = before !== null && sameColumns(columns, before.columns);
  if (!continues && (rows.length < MIN_ROWS || !headed)) return null;
  if (!looksLikeData(rows)) return null;
  // Justified text in a narrow column has wide spaces too, sometimes three lines in a row.
  const narrowest = Math.min(...gaps.map(([left, right]) => right - left));
  if (rows.every((r) => startsLow(r[0]!)) && narrowest < 1.5 * own[0]!.size) return null;
  // A table is drawn row by row. Columns of prose, and two addresses side by side, are drawn
  // one column at a time.
  const all = cells.map((row) => row.flat());
  const used = all.flat();
  const from = Math.min(...used);
  const to = Math.max(...used);
  for (let r = 1, last = Math.max(...all[0]!); r < all.length; r++) {
    if (Math.min(...all[r]!) < last) return null;
    last = Math.max(...all[r]!);
  }
  if (pieces.slice(from, to + 1).filter(visible).length !== used.length) return null;
  return { from, to, rows, headed: false, columns };
}

// A space between two pieces of one cell, unless they are parts of one word. Some writers
// place letters one by one, so a small distance alone doesn't make a space: the PDF reader
// gives a space as a piece of its own.
function between(pieces: Piece[], a: number, b: number): string {
  const [first, second] = [pieces[a]!, pieces[b]!];
  if (Math.abs(first.y - second.y) >= 0.35 * first.size) return endsInHyphen(first.str) ? "" : " ";
  return b === a + 1 ? "" : " ";
}
// "FIN-" at the end of a line and "607" on the next are one code.
const endsInHyphen = (text: string) => /[\p{L}\p{N}]-$/u.test(text);

// Most writers finish a cell before they draw the next, so going back to an earlier column
// means a new row, however the text is wrapped or centred. Null when that says nothing: every
// line is drawn on its own, so each would be a row.
function drawnRows(pieces: Piece[], lines: Line[], columnOf: (s: Segment) => number, columns: number): number[][][] | "unclear" | null {
  const placed = lines.flatMap((line, at) => line.segments.flatMap((s) => s.pieces.map((i) => ({ i, at, column: columnOf(s) })))).sort((a, b) => a.i - b.i);
  const rows: { cells: number[][]; first: number; last: number }[] = [];
  const widest = Array.from({ length: columns }, (_, c) => Math.max(0, ...lines.flatMap((l) => l.segments.filter((s) => columnOf(s) === c).map((s) => s.right - s.left))));
  let column = Infinity;
  let at = 0;
  // Down a line in the same column: wrapped text, unless its first word would have fitted on
  // the line above. Then it is the next row, and the one before had nothing after this cell.
  const apart = (a: number, b: number) => lines[a]!.y - lines[b]!.y;
  const rowSteps = placed.slice(1).flatMap((p, k) => (p.column < placed[k]!.column && p.at > placed[k]!.at ? [apart(p.at - 1, p.at)] : []));
  const rowStep = rowSteps.length > 1 ? Math.min(...rowSteps) : Infinity;
  const fits = (piece: { i: number; at: number; column: number }) => {
    if (piece.at > at && apart(at, piece.at) > rowStep * 0.97 && apart(at, piece.at) > 1.6 * lines[at]!.size) return true;
    const above = lines[at]!.segments.find((s) => columnOf(s) === piece.column);
    const { str, width, size } = pieces[piece.i]!;
    const word = width * (str.trimStart().split(/\s/, 1)[0]!.length / Math.max(1, str.length));
    return piece.at > at && above !== undefined && above.right - above.left + 0.3 * size + word < widest[piece.column]!;
  };
  for (const piece of placed) {
    // Back up within one column: two cells so close that they were taken for one.
    if (piece.column === column && piece.at < at) return "unclear";
    if (piece.column < column || (piece.column === column && fits(piece))) rows.push({ cells: Array.from({ length: columns }, () => []), first: piece.at, last: piece.at });
    const row = rows.at(-1)!;
    row.cells[piece.column]!.push(piece.i);
    row.first = Math.min(row.first, piece.at);
    row.last = Math.max(row.last, piece.at);
    column = piece.column;
    at = piece.at;
  }
  if (rows.every((r) => r.first === r.last)) return null;
  // Rows stand one below the other. Columns of prose, drawn one at a time, don't.
  return rows.every((r, k) => k === 0 || r.first > rows[k - 1]!.last) ? rows.map((r) => r.cells) : null;
}

function spacedRows(lines: Line[], columnOf: (s: Segment) => number, columns: number): number[][][] | null {
  const groups = rowsOf(lines, columnOf);
  return groups && groups.map((group) => {
    const row: number[][] = Array.from({ length: columns }, () => []);
    for (const line of group) for (const s of line.segments) row[columnOf(s)]!.push(...s.pieces);
    return row;
  });
}

// Which lines belong to one row. Text wrapped inside a cell makes a row of several lines,
// closer together than the rows are. Null when the lines don't say which it is.
function rowsOf(lines: Line[], columnOf: (s: Segment) => number): Line[][] | null {
  const steps = lines.slice(1).map((line, i) => lines[i]!.y - line.y);
  const closest = Math.min(...steps);
  const groups: Line[][] = [[lines[0]!]];
  lines.slice(1).forEach((line, i) => {
    if (steps[i]! > closest * 1.2) groups.push([line]);
    else groups.at(-1)!.push(line);
  });
  const full = (line: Line) => line.segments.length;
  const most = Math.max(...lines.map(full));
  const partial = lines.some((line) => full(line) < most);
  const wrapped = groups.length > 2 && partial && groups.every((g) => g.length <= MAX_WRAPPED);
  if (wrapped) return groups;

  // Evenly spaced, so each line is a row, unless it only carries on one cell of the line above.
  const rows: Line[][] = [];
  for (const line of lines) {
    const starts = columnOf(line.segments[0]!) === 0;
    if (starts || rows.length === 0) rows.push([line]);
    else if (line.segments.length === 1 && most > 1) rows.at(-1)!.push(line);
    else return null; // the first column is empty: a row of its own, or the rest of one?
  }
  return rows;
}
const MAX_WRAPPED = 12;
const startsLow = (text: string) => /^\p{Ll}/u.test(text);

// Words, or the years that head columns of figures. The corner may be empty.
function looksLikeHeadings(row: string[]): boolean {
  if (row.some((c) => /[.,;:]$/.test(c) && c.length > 8)) return false; // a sentence
  // A date, a phone number: a row of values, so the headings are missing or were elsewhere.
  if (row.some((c) => (c.match(/\d/g)?.length ?? 0) > 4)) return false;
  return row.slice(1).every(Boolean) && row.every((c) => /\p{L}/u.test(c) || /^(?:19|20)\d\d$/.test(c) || c === "") && row.some((c) => /\p{L}/u.test(c));
}

function looksLikeData(rows: string[][]): boolean {
  const cells = rows.flat();
  const filled = cells.filter((c) => /[\p{L}\p{N}]/u.test(c));
  if (filled.length < cells.length * 0.4) return false; // a form with lines to write on
  if (rows.slice(1).some((r) => r.filter(Boolean).length === 0)) return false;
  // Lines drawn with characters: the cells can't be told from the drawing.
  if (cells.some((c) => /(?:^|\s)[/|](?:\s|$)/.test(c) || c.startsWith("|"))) return false;
  // One row in lower case among others that aren't: the rest of the row above, taken for one.
  const first = rows.map((r) => r[0]!).filter(Boolean);
  const low = first.filter(startsLow).length;
  if (low > 0 && low < first.length - 1) return false;
  // A list: its "columns" are the numbers or bullets, and the text.
  if (rows.every((r) => /^(?:[^\p{L}\p{N}]|\(?[\p{L}\p{N}]{1,3}[.)])$/u.test(r[0]!))) return false;
  // Prose side by side: every column is long.
  const columns = rows[0]!.map((_, c) => rows.map((r) => r[c]!.length).sort((a, b) => a - b)[rows.length >> 1]!);
  return !columns.every((length) => length > 30);
}
