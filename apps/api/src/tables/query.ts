import { z } from "zod";
import { showAmount, showValue, type Column, type RowValues, type Value } from "./rows.js";

// The question as a small form the model fills in, and the code that works it out over
// every row (ADR-062). The model never sees the sum being made, and can't write any code:
// a form with a wrong column or operation is refused, not guessed at.
export const OPERATIONS = ["sum", "average", "count", "highest", "lowest", "list"] as const;
export const TESTS = ["equals", "not_equals", "contains", "above", "below", "at_least", "at_most", "empty", "not_empty"] as const;

export const tableQuery = z.object({
  operation: z.enum(OPERATIONS),
  column: z.string().optional(),
  filters: z.array(z.object({ column: z.string(), test: z.enum(TESTS), value: z.string().optional() })).max(8).default([]),
  groupBy: z.string().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type TableQuery = z.infer<typeof tableQuery>;

export interface TableRow extends RowValues {
  chunkId: string;
}
export interface Table {
  columns: Column[];
  rows: TableRow[];
}

export interface Calculation {
  what: string; // "Total of Monthly rent, for each Town"
  where: string[]; // "Manager is Ama Owusu"
  used: number; // rows that went into it
  of: number; // rows in the table
  leftOut: string[]; // what was skipped, and why
  result: string[]; // "$258,600", or a line for each group
  columns: string[];
  rows: { number: number; cells: string[] }[]; // the rows behind it, up to MAX_ROWS
}

// The query can't be run as asked; the answer is then written without it.
export class QueryError extends Error {}

const MAX_ROWS = 50;

export function runQuery(table: Table, query: TableQuery): { calculation: Calculation; chunkId: string } {
  const find = (name: string): number => {
    const exact = table.columns.findIndex((c) => fold(c.name) === fold(name));
    if (exact < 0) throw new QueryError(`no column ${name}`);
    return exact;
  };
  const { operation, groupBy } = query;
  const measured = operation === "sum" || operation === "average" || operation === "highest" || operation === "lowest";
  if (measured && !query.column) throw new QueryError(`${operation} needs a column`);
  const c = measured ? find(query.column!) : -1;
  const column = table.columns[c];
  if (column?.mixed) throw new QueryError("a column in more than one unit");
  if (column && (operation === "sum" || operation === "average") && column.kind !== "number") throw new QueryError("not a column of numbers");
  if (column?.kind === "text") throw new QueryError("not a column of numbers or dates");
  if (groupBy && operation !== "sum" && operation !== "average" && operation !== "count") throw new QueryError(`${operation} can't have groupBy; for the most or least in total, use sum with groupBy`);

  const leftOut: string[] = [];
  const totals = totalRows(table, c);
  const data = table.rows.filter((r) => !totals.has(r));
  if (totals.size > 0) leftOut.push(`${rowList([...totals].map((r) => r.n))}, which already ${totals.size === 1 ? "holds a total" : "hold totals"}`);

  const tests = query.filters.map((f) => {
    const at = find(f.column);
    return { matches: testOf(f.test, f.value ?? "", table.columns[at]!), at, label: describe(table.columns[at]!, f.test, f.value ?? "") };
  });
  let rows = data.filter((r) => tests.every((t) => t.matches(r.v[t.at] ?? null)));
  if (measured) {
    const usable: TableRow[] = [];
    const without: TableRow[] = [];
    const again = rows.filter((r) => r.again?.includes(c));
    if (again.length > 0) leftOut.push(`${rowList(again.map((r) => r.n))}, sharing a merged amount already counted`);
    for (const r of rows) if (!r.again?.includes(c)) (r.v[c] != null && (column!.kind === "date" || typeof r.v[c] === "number") ? usable : without).push(r);
    if (without.length > 0) leftOut.push(`${rowList(without.map((r) => r.n))}, with no ${column!.kind === "number" ? "number" : "date"} under ${column!.name}`);
    rows = usable;
  }

  let result: string[];
  let shown = rows;
  const name = column?.name ?? "";
  if (rows.length === 0) {
    result = [operation === "count" ? "0" : "No row matches"];
  } else if (operation === "highest" || operation === "lowest") {
    const sorted = [...rows].sort((a, b) => (operation === "highest" ? -1 : 1) * compare(a.v[c]!, b.v[c]!));
    const last = sorted[Math.min(query.limit ?? 1, sorted.length) - 1]!.v[c]!;
    shown = sorted.filter((r) => (operation === "highest" ? compare(r.v[c]!, last) >= 0 : compare(r.v[c]!, last) <= 0)); // ties too
    result = shown.slice(0, MAX_ROWS).map((r) => `Row ${r.n}: ${showValue(r.v[c]!, column!)}`);
  } else if (operation === "list") {
    result = [`${rows.length} ${rows.length === 1 ? "row" : "rows"}`];
  } else {
    const amount = (of: TableRow[]) => {
      if (operation === "count") return of.length;
      const sum = exactSum(of.map((r) => r.v[c] as number));
      return operation === "sum" ? sum : sum / of.length;
    };
    const show = (value: number) => (operation === "count" ? value.toLocaleString("en-US") : showAmount(value, column!.unit));
    if (groupBy) {
      const g = find(groupBy);
      const groups = new Map<string, { label: string; rows: TableRow[] }>();
      for (const r of rows) {
        const label = showValue(r.v[g] ?? null, table.columns[g]!) || "(empty)";
        const group = groups.get(fold(label)) ?? { label, rows: [] };
        group.rows.push(r);
        groups.set(fold(label), group);
      }
      const all = [...groups.values()].map((group) => ({ label: group.label, value: amount(group.rows) })).sort((a, b) => b.value - a.value);
      result = all.slice(0, MAX_ROWS).map((group) => `${group.label}: ${show(group.value)}`);
      result.unshift(`${all.length} ${all.length === 1 ? "value" : "different values"} of ${table.columns[g]!.name}${all.length > MAX_ROWS ? `, the first ${MAX_ROWS} shown` : ""}`);
    } else {
      result = [show(amount(rows))];
    }
  }

  const by = groupBy ? `, for each ${table.columns[find(groupBy)]!.name}` : "";
  const what = {
    sum: `Total of ${name}`,
    average: `Average of ${name}`,
    count: "Number of rows",
    highest: `Highest ${name}`,
    lowest: `Lowest ${name}`,
    list: "Matching rows",
  }[operation];
  return {
    calculation: {
      what: `${what}${by}`,
      where: tests.map((t) => t.label),
      used: rows.length,
      of: data.length,
      leftOut,
      result,
      columns: table.columns.map((col) => col.name),
      rows: shown.slice(0, MAX_ROWS).map((r) => ({ number: r.n, cells: table.columns.map((col, i) => showValue(r.v[i] ?? null, col)) })),
    },
    chunkId: (shown[0] ?? table.rows[0]!).chunkId,
  };
}

const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

// Adding 0.1 ten times in floating point gives 0.9999999999999999. Neumaier's sum keeps
// what each step loses.
function exactSum(values: number[]): number {
  let sum = 0;
  let lost = 0;
  for (const v of values) {
    const next = sum + v;
    lost += Math.abs(sum) >= Math.abs(v) ? sum - next + v : v - next + sum;
    sum = next;
  }
  return sum + lost;
}

const TOTAL = /^(?:(?:grand|sub|overall)[ -]?)?totals?(?:\s*[:(].*|\s+(?:for|of)\s.*|\s+\d{4})?$|\S\s+(?:sub-?)?total$/i;

// Rows that already add others up. Counted with the rest, they would double the answer.
function totalRows(table: Table, column: number): Set<TableRow> {
  const found = new Set(table.rows.filter((r) => r.v.filter((v) => typeof v === "string").slice(0, 2).some((v) => TOTAL.test((v as string).trim()))));
  // Without a label: the last row, its first cell empty, equal to the sum of those above.
  const last = table.rows.at(-1);
  if (column > 0 && last && table.rows.length > 2 && !found.has(last) && (last.v[0] ?? null) === null && typeof last.v[column] === "number") {
    const above = exactSum(table.rows.filter((r) => r !== last && !found.has(r)).map((r) => r.v[column]).filter((v) => typeof v === "number"));
    if (Math.abs(above - last.v[column]) < 0.005 && above !== 0) found.add(last);
  }
  return found;
}

function testOf(test: (typeof TESTS)[number], wanted: string, column: Column): (value: Value) => boolean {
  if (test === "empty") return (v) => v === null;
  if (test === "not_empty") return (v) => v !== null;
  if (test === "contains") return (v) => v !== null && fold(showValue(v, column)).includes(fold(wanted));
  if (column.kind === "number") {
    const percent = column.unit?.percent && /%/.test(wanted);
    const target = Number(wanted.replace(/[^\d.eE+-]/g, "")) / (percent ? 100 : 1);
    if (!/\d/.test(wanted) || !Number.isFinite(target)) throw new QueryError(`${wanted} is not a number`);
    const near = (v: number) => Math.abs(v - target) < 1e-9 * Math.max(1, Math.abs(target));
    if (test === "equals") return (v) => typeof v === "number" && near(v);
    if (test === "not_equals") return (v) => typeof v === "number" && !near(v);
    return (v) => typeof v === "number" && inOrder(test, near(v) ? 0 : compare(v, target));
  }
  if (test === "equals") return (v) => v !== null && fold(String(v)) === fold(wanted);
  if (test === "not_equals") return (v) => v !== null && fold(String(v)) !== fold(wanted);
  if (column.kind !== "date" || !/^\d{4}-\d\d-\d\d/.test(wanted)) throw new QueryError("only numbers and dates have an order");
  // By the day, so "up to 1 March" includes 1 March at noon.
  return (v) => typeof v === "string" && inOrder(test, compare(v.slice(0, 10), wanted.slice(0, 10)));
}

const inOrder = (test: string, order: number) =>
  test === "above" ? order > 0 : test === "below" ? order < 0 : test === "at_least" ? order >= 0 : order <= 0;

function describe(column: Column, test: (typeof TESTS)[number], value: string): string {
  const date = column.kind === "date";
  const words = {
    equals: "is",
    not_equals: "is not",
    contains: "contains",
    above: date ? "is after" : "is above",
    below: date ? "is before" : "is below",
    at_least: date ? "is on or after" : "is at least",
    at_most: date ? "is on or before" : "is at most",
    empty: "is empty",
    not_empty: "is filled in",
  }[test];
  return `${column.name} ${words}${test === "empty" || test === "not_empty" ? "" : ` ${value}`}`;
}

// "rows 3, 4 and 9", or how many when there are a lot.
function rowList(numbers: number[]): string {
  if (numbers.length === 1) return `row ${numbers[0]}`;
  if (numbers.length > 6) return `${numbers.length} rows`;
  return `rows ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
}
