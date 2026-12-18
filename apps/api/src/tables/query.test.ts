import { describe, expect, it } from "vitest";
import { parseCsv } from "../ingestion/csv.js";
import { parseXlsx } from "../ingestion/xlsx.js";
import type { Block } from "../ingestion/text.js";
import { xlsx, type TestCell } from "../test/files.js";
import { QueryError, runQuery, tableQuery, type Table, type TableQuery } from "./query.js";

// Through the real readers, as a file would come: the numbers a query gets are theirs.
const tableOf = (blocks: Block[]): Table => ({
  columns: blocks[0]!.rows!.columns,
  rows: blocks.filter((b) => b.rows!.table === blocks[0]!.rows!.table).flatMap((b, i) => b.rows!.rows.map((r) => ({ ...r, chunkId: `chunk${i}` }))),
});
const csv = (text: string) => tableOf(parseCsv(Buffer.from(text)));
const sheet = (rows: (TestCell[] | null)[], formats?: (number | string)[], merges?: string[]) =>
  tableOf(parseXlsx(xlsx([{ name: "Data", rows, ...(merges ? { merges } : {}) }], formats)));
const run = (table: Table, query: Partial<TableQuery> & Pick<TableQuery, "operation">) => runQuery(table, tableQuery.parse(query)).calculation;

const rents = csv("Branch,Town,Rent,Ends\nHarbour,Accra,\"$1,200.50\",2027-03-01\nMall,Accra,$900,2028-01-15\nHill,Ho,$900,2027-12-31\nCampus,Tema,ask Ama,2027-06-30");

describe("totals", () => {
  it("adds up a column, says what it left out, and keeps the unit", () => {
    expect(run(rents, { operation: "sum", column: "Rent" })).toMatchObject({
      what: "Total of Rent",
      result: ["$3,000.50"],
      used: 3,
      of: 4,
      leftOut: ["row 5, with no number under Rent"],
    });
  });

  it("uses exact values, not the rounded ones a cell shows", () => {
    const table = sheet([["Item", "Cost"], ["a", { n: 10.4, style: 1 }], ["b", { n: 10.4, style: 1 }], ["c", { n: 10.4, style: 1 }]], [0, '"$"0']);
    expect(run(table, { operation: "sum", column: "Cost" }).result).toEqual(["$31.20"]); // shown as $10 three times
    expect(run(table, { operation: "average", column: "Cost" }).result).toEqual(["$10.40"]);
  });

  it("doesn't drift when adding many decimals", () => {
    expect(run(csv(`Item,Cost\n${"x,0.1\n".repeat(1000)}`), { operation: "sum", column: "Cost" }).result).toEqual(["100"]);
  });

  it("never counts a total row as well as the rows it adds up", () => {
    for (const label of ["Total", "TOTAL:", "Grand total", "Sub-total", "Accra total", "Total for 2027", "Total 2027"]) {
      const calculation = run(csv(`Item,Cost\nTea,3\nMilk,4\n${label},7`), { operation: "sum", column: "Cost" });
      expect([label, calculation.result, calculation.leftOut]).toEqual([label, ["7"], ["row 4, which already holds a total"]]);
    }
    expect(run(csv("Item,Cost\nTea,3\nMilk,4\n,7"), { operation: "sum", column: "Cost" }).result).toEqual(["7"]); // no label at all
  });

  it("keeps rows that only sound like totals", () => {
    expect(run(csv("Supplier,Cost\nTotal Energies,3\nTotally Tea,4"), { operation: "sum", column: "Cost" }).result).toEqual(["7"]);
  });

  it("counts a merged amount once, though its label goes with every row", () => {
    const table = sheet([["City", "Budget", "Shop"], ["Accra", 500, "A"], [null, null, "B"], ["Tema", 100, "C"]], undefined, ["A2:A3", "B2:B3"]);
    expect(run(table, { operation: "sum", column: "Budget" }).result).toEqual(["600"]);
    expect(run(table, { operation: "sum", column: "Budget" }).leftOut).toEqual(["row 3, sharing a merged amount already counted"]);
    expect(run(table, { operation: "count", filters: [{ column: "City", test: "equals", value: "accra" }] }).result).toEqual(["2"]);
    // A merged number can be a label too, such as a year: each row still has it.
    const years = sheet([["Year", "Sales"], [2027, 5], [null, 6], [2028, 7]], undefined, ["A2:A3"]);
    expect(run(years, { operation: "sum", column: "Sales", filters: [{ column: "Year", test: "equals", value: "2027" }] }).result).toEqual(["11"]);
  });

  it("averages percentages as percentages", () => {
    expect(run(sheet([["Item", "Rise"], ["a", { n: 0.06, style: 1 }], ["b", { n: 0.03, style: 1 }]], [0, 9]), { operation: "average", column: "Rise" }).result).toEqual(["4.50%"]);
  });

  it("reads amounts where a comma is the decimal mark", () => {
    expect(run(csv("Item;Cost\nTea;1.234,50\nMilk;3,50"), { operation: "sum", column: "Cost" }).result).toEqual(["1,238"]);
  });

  it("adds (5) and -5 as negative", () => {
    expect(run(csv("Item,Cost\na,10\nb,(5)\nc,-2"), { operation: "sum", column: "Cost" }).result).toEqual(["3"]);
  });

  it("groups, whatever the case and spacing, largest first", () => {
    const table = csv("Town,Cost\nAccra,1\nTema,5\naccra ,2\n,4");
    expect(run(table, { operation: "sum", column: "Cost", groupBy: "Town" })).toMatchObject({
      what: "Total of Cost, for each Town",
      result: ["3 different values of Town", "Tema: 5", "(empty): 4", "Accra: 3"],
    });
  });

  it("doesn't mix up two tables on one sheet", () => {
    const table = sheet([["Item", "Cost"], ["Tea", 3], ["Milk", 4], null, ["Person", "Role", "Hours"], ["Ama", "Lead", 40], ["Kofi", "Cook", 38], ["Esi", "Cook", 12]]);
    expect(table.columns[1]).toMatchObject({ name: "Cost", kind: "number" });
    expect(run(table, { operation: "sum", column: "Cost" })).toMatchObject({ result: ["7"], of: 2 });
  });

  it("stays quick on a very long table", () => {
    const rows = Array.from({ length: 60_000 }, (_, i) => ({ n: i + 2, v: [`Item ${i}`, i % 2 ? i : null], chunkId: "c" }));
    const started = performance.now();
    const table: Table = { columns: [{ name: "Item", kind: "text" }, { name: "Cost", kind: "number" }], rows };
    expect(run(table, { operation: "sum", column: "Cost" })).toMatchObject({ result: ["900,000,000"], used: 30_000 });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("refuses what would mean nothing", () => {
    const mixed = csv("Item,Cost\na,$5\nb,€5");
    const refused: [Table, Partial<TableQuery> & Pick<TableQuery, "operation">][] = [
      [mixed, { operation: "sum", column: "Cost" }], // dollars and euros
      [rents, { operation: "sum", column: "Branch" }],
      [rents, { operation: "sum", column: "Ends" }],
      [rents, { operation: "sum", column: "Price" }], // no such column
      [rents, { operation: "sum" }],
      [rents, { operation: "list", filters: [{ column: "Town", test: "above", value: "Accra" }] }],
      [rents, { operation: "count", filters: [{ column: "Rent", test: "above", value: "lots" }] }],
      [csv("Code,Item\n00123,a\n00124,b"), { operation: "sum", column: "Code" }],
    ];
    for (const [table, query] of refused) expect(() => run(table, query), JSON.stringify(query)).toThrow(QueryError);
  });
});

describe("rankings, lists and filters", () => {
  it("finds the highest, with ties, and cites a passage that holds one", () => {
    expect(run(rents, { operation: "highest", column: "Rent" }).result).toEqual(["Row 2: $1,200.50"]);
    expect(run(rents, { operation: "lowest", column: "Rent" }).rows.map((r) => r.cells[0])).toEqual(["Mall", "Hill"]);
    const long = csv(`Item,Cost\n${Array.from({ length: 400 }, (_, i) => `A long name for item ${i},${i}`).join("\n")}`);
    const { calculation, chunkId } = runQuery(long, tableQuery.parse({ operation: "highest", column: "Cost", limit: 3 }));
    expect(calculation.rows.map((r) => r.number)).toEqual([401, 400, 399]);
    expect(chunkId).toBe(long.rows.at(-1)!.chunkId);
  });

  it("finds the earliest and compares dates by the day", () => {
    expect(run(rents, { operation: "lowest", column: "Ends" }).result).toEqual(["Row 2: 2027-03-01"]);
    const before = run(rents, { operation: "list", filters: [{ column: "Ends", test: "at_most", value: "2027-06-30" }] });
    expect(before).toMatchObject({ where: ["Ends is on or before 2027-06-30"], result: ["2 rows"] });
  });

  it("applies every filter", () => {
    const at = (filters: TableQuery["filters"]) => run(rents, { operation: "count", filters }).result;
    expect(at([{ column: "town", test: "equals", value: " ACCRA" }, { column: "Rent", test: "above", value: "$1,000" }])).toEqual(["1"]);
    expect(at([{ column: "Branch", test: "contains", value: "ha" }])).toEqual(["1"]);
    expect(at([{ column: "Town", test: "equals", value: "Kumasi" }])).toEqual(["0"]);
  });

  it("matches a percentage however it is written", () => {
    const table = sheet([["Item", "Rise"], ["a", { n: 0.07, style: 1 }], ["b", { n: 0.03, style: 1 }]], [0, 9]);
    for (const value of ["7%", "0.07"]) expect(run(table, { operation: "count", filters: [{ column: "Rise", test: "equals", value }] }).result).toEqual(["1"]);
    expect(run(table, { operation: "count", filters: [{ column: "Rise", test: "at_least", value: "7%" }] }).result).toEqual(["1"]);
  });

  it("says when it shows only some of the rows", () => {
    const calculation = run(csv(`Item,Cost\n${"x,1\n".repeat(80)}`), { operation: "list" });
    expect([calculation.used, calculation.rows.length]).toEqual([80, 50]);
  });
});
