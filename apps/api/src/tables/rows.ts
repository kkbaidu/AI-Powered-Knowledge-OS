import { numberFormat } from "../ingestion/numberFormat.js";

// A table's rows with their exact values, kept beside the passage that shows them (ADR-062).
// The passage says "$1,200"; a sum needs 1200.4. Kept per passage, so they are found, hidden
// and deleted with it, and every row knows which passage to cite.
export interface PassageRows {
  table: string; // "Rents!2": the sheet, and the row its headings are in. Same for every passage of a table
  sheet: string | null; // null for a CSV file, which has no sheets
  columns: Column[];
  rows: RowValues[];
}
export interface RowValues {
  n: number; // the row number in the sheet
  v: Value[]; // by column
  again?: number[]; // columns whose value is a merged cell's, copied from the row above: not a second amount
}
export type Value = string | number | null;
export interface Column {
  name: string;
  kind: "number" | "date" | "text"; // date: every value is written 2027-03-01, so they compare as text
  unit?: Unit;
  mixed?: true; // amounts in more than one unit, such as $ and €: kept as written, never added up
}
export interface Unit {
  before: string; // "$"
  after: string; // " kg"
  percent?: true; // 0.06 is 6%
}

const ISO_DATE = /^\d{4}-\d\d-\d\d(?: \d\d:\d\d)?$/;
const AMOUNT = /^([-+(]?)\s?([A-Z]{0,3}\p{Sc}\s?|[A-Z]{3}\s)?([-+]?)(\d[\d.,]*|\.\d+)\s?(%|\p{Sc}|\p{L}{1,8}\.?)?(\)?)$/u;
// What people write for "nothing here".
const BLANK = /^(?:[-–—]|n\/?a|nil|none|tbc|tbd)$/i;

export interface RawCell {
  text: string;
  value?: number; // what the file stores, when it is a number
  code?: string; // its number format
  repeated?: true; // copied down from a merged cell: the row has it, but it isn't a second amount
}

// Reads a table's columns together, because a value alone can be unclear: "1,234" is a
// thousand or one and a bit, depending on how the rest of its column is written.
export function typedColumns(headings: string[], rows: (RawCell | undefined)[][]): { columns: Column[]; values: Value[][] } {
  const values: Value[][] = rows.map(() => []);
  const columns = headings.map((name, c): Column => {
    const cells = rows.map((r) => r[c]);
    const filled = cells.filter((cell): cell is RawCell => cell !== undefined && !BLANK.test(cell.text));
    if (filled.length > 0 && filled.every((cell) => ISO_DATE.test(cell.text))) {
      cells.forEach((cell, r) => (values[r]![c] = cell && !BLANK.test(cell.text) ? cell.text : null));
      return { name, kind: "date" };
    }
    const commaDecimals = filled.some((cell) => /\d,\d{1,2}(?!\d)|\d,\d{4,}|\d\.\d{3},\d/.test(cell.text) && cell.value === undefined);
    const read = cells.map((cell) => (cell ? amountOf(cell, commaDecimals) : null));
    // Mostly amounts, so a stray "ask Ama" doesn't turn a column of prices into words.
    const numeric = filled.length > 0 && read.filter(Boolean).length >= filled.length * 0.7;
    cells.forEach((cell, r) => {
      values[r]![c] = !cell || BLANK.test(cell.text) ? null : numeric && read[r] ? read[r].value : cell.text;
    });
    if (!numeric) return { name, kind: "text" };
    const units = new Map(read.filter((a) => a !== null).map((a) => [JSON.stringify(a.unit), a.unit]));
    const bare = JSON.stringify({ before: "", after: "" });
    const named = [...units].filter(([key]) => key !== bare).map(([, unit]) => unit);
    // "$" on the first row only is common, and fine; 6% beside a plain 12 is not.
    if (named.length > 1 || (named[0]?.percent && units.has(bare))) {
      cells.forEach((cell, r) => (values[r]![c] = cell && !BLANK.test(cell.text) ? cell.text : null));
      return { name, kind: "text", mixed: true };
    }
    return { name, kind: "number", ...(named[0] ? { unit: named[0] } : {}) };
  });
  return { columns, values };
}

function amountOf(cell: RawCell, commaDecimals: boolean): { value: number; unit: Unit } | null {
  if (cell.value !== undefined) return { value: cell.value, unit: unitOf(cell.code) };
  const [, open, before = "", sign, digits, after = ""] = AMOUNT.exec(cell.text.trim()) ?? [];
  if (!digits || /^0\d/.test(digits)) return null; // 00123 is a code, not a number
  const plain = commaDecimals ? digits.replace(/\./g, "").replace(",", ".") : digits.replace(/,/g, "");
  let value = Number(plain);
  if (!Number.isFinite(value)) return null; // 1.2.3
  if (open === "-" || open === "(" || sign === "-") value = -value;
  if (after === "%") return { value: value / 100, unit: { before: "", after: "%", percent: true } };
  const spaced = after && !/^\p{Sc}$/u.test(after) ? ` ${after}` : after;
  return { value, unit: { before: before.trim().length > 1 ? `${before.trim()} ` : before.trim(), after: spaced } };
}

// The unit in a number format, found by using it: '"$"#,##0' shows 1 as "$1".
function unitOf(code: string | undefined): Unit {
  const none = { before: "", after: "" };
  if (!code) return none;
  const show = numberFormat(164, code, false);
  const [, before = "", digits, after = ""] = /^([^\d-]*)([\d.,]+)(.*)$/.exec(show(1_000_000)) ?? [];
  const scale = digits ? Number(digits.replace(/,/g, "")) / 1_000_000 : 0;
  if (scale === 100 && after.includes("%")) return { before, after, percent: true };
  return scale === 1 ? { before, after } : none; // shown in thousands or millions: the plain number is clearer
}

// An amount as the sheet would show it, with enough decimals not to hide any.
export function showAmount(value: number, unit: Unit | undefined): string {
  const shown = Number((Math.abs(value) * (unit?.percent ? 100 : 1)).toPrecision(14));
  const places = Number.isInteger(shown) ? 0 : 2;
  const digits = shown.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: shown < 1 ? 4 : 2 });
  return `${value < 0 ? "-" : ""}${unit?.before ?? ""}${digits}${unit?.after ?? ""}`;
}

export const showValue = (value: Value, column: Column): string =>
  value === null ? "" : typeof value === "number" ? showAmount(value, column.unit) : value;
