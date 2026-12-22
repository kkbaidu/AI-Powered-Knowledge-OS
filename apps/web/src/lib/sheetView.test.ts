import { describe, expect, it } from "vitest";
import { columnStyles, isPartOfTable, parseSheetPassage, sheetBlocks } from "./sheetView";
import type { Passage } from "./sourceView";

const passage = (position: number, section: string, content: string): Passage => ({ id: `p${position}`, position, section, page: null, content });

describe("parseSheetPassage", () => {
  it("turns a passage back into its table, empty cells in their place", () => {
    expect(parseSheetPassage("Prices 2027\nRow | Item | Cost | Rise\n4 | Tea |  | 2%")).toEqual({
      intro: "Prices 2027",
      columns: ["Item", "Cost", "Rise"],
      rows: [{ number: 4, cells: ["Tea", "", "2%"] }],
    });
  });

  it("gives a value past the last heading a column of its own", () => {
    expect(parseSheetPassage("Row | Item\n2 | Tea | note")!.columns).toEqual(["Item", ""]);
  });

  it("leaves what isn't a table as text", () => {
    expect(parseSheetPassage("Row 2: City: Accra; Sales: 4")).toBeNull();
    expect(parseSheetPassage("Row | Item\n2 | a very long\ncut-off row")).toBeNull();
  });
});

describe("isPartOfTable", () => {
  it("is true only when a spreadsheet has rows the source doesn't hold", () => {
    const at = (name: string, section: string | null) => isPartOfTable({ document: { name }, section });
    expect(at("Rents.xlsx", "Rents, rows 1–23 of 92")).toBe(true);
    expect(at("Rents.csv", "Rows 87–92 of 92")).toBe(true);
    expect(at("Rents.xlsx", "Rents, rows 1–92 of 92")).toBe(false);
    expect(at("Guide.docx", "Table, rows 1–2 of 9")).toBe(false);
    expect(isPartOfTable(null)).toBe(false);
  });
});

describe("sheetBlocks", () => {
  it("joins a table's parts, marks the cited rows, and starts again at a new table or sheet", () => {
    const blocks = sheetBlocks(
      [
        passage(0, "Prices, rows 1–2 of 9", "Row | Item\n2 | Tea"),
        passage(1, "Prices, rows 3–3 of 9", "Row | Item\n3 | Milk"),
        passage(2, "Prices, rows 8–9 of 9", "Row | Person\n9 | Ama"),
        passage(3, "Staff, rows 1–2 of 2", "Row | Person\n2 | Kofi"),
      ],
      "p1",
    );
    expect(blocks.map((b) => [b.sheet, b.columns, b.rows.map((r) => [r.number, r.cited])])).toEqual([
      ["Prices", ["Item"], [[2, false], [3, true]]],
      [null, ["Person"], [[9, false]]],
      ["Staff", ["Person"], [[2, false]]],
    ]);
  });

  it("marks no row when the sheet is opened from its workspace (ADR-073)", () => {
    const blocks = sheetBlocks([passage(0, "Prices, rows 1–2 of 9", "Row | Item\n2 | Tea"), passage(1, "Prices, rows 3–3 of 9", "Row | Item\n3 | Milk")], null);
    expect(blocks.flatMap((b) => b.rows.map((r) => r.cited))).toEqual([false, false]);
  });

  it("has no sheet name for a CSV file", () => {
    expect(sheetBlocks([passage(0, "Rows 1–2 of 2", "Row | Item\n2 | Tea")], "p0")[0]!.sheet).toBeNull();
  });
});

describe("columnStyles", () => {
  it("finds columns of figures and of short values, ignoring empty cells", () => {
    const part = parseSheetPassage("Row | Item | Cost | Rise | Code | From | Note\n2 | Tea | $1,200.50 | 6% | A1 | 2027-03-01 | Ordered from the usual supplier\n3 | Milk | GH₵ 3 |  | 22 | 2027-03-02")!;
    expect(columnStyles(part)).toEqual(["short", "number", "number", "short", "short", undefined]);
  });
});
