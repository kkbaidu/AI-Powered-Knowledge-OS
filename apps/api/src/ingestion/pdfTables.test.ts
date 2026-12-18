import { describe, expect, it } from "vitest";
import { placedPdf, placedTable, type Placed } from "../test/files.js";
import { extractBlocks } from "./extract.js";
import { taggedTables, type Piece, type TagNode } from "./pdfTables.js";

const read = async (...pages: Placed[][]) => extractBlocks("application/pdf", await placedPdf(...pages));
const tables = async (...pages: Placed[][]) => (await read(...pages)).flatMap((b) => (b.table ? [b.table] : []));
const at = [50, 200, 320];
const LEAVE = [
  ["Leave type", "Days", "Who approves"],
  ["Annual leave", "25", "Line manager"],
  ["Sick leave", "10", "Line manager"],
  ["Study leave", "5", "Head of department"],
];

describe("tables in a PDF, from where the words stand", () => {
  it("reads rows and columns, and keeps the text around them in order", async () => {
    const before: Placed = ["These rules apply to everyone.", 50, 740];
    const after: Placed = ["Ask the people team about anything else.", 50, 560];
    expect(await read([before, ...placedTable(at, LEAVE), after])).toEqual([
      { text: "These rules apply to everyone.", page: 1 },
      {
        text: "Leave type | Days | Who approves\nAnnual leave | 25 | Line manager\nSick leave | 10 | Line manager\nStudy leave | 5 | Head of department",
        page: 1,
        table: { head: "Leave type | Days | Who approves", rows: ["Annual leave | 25 | Line manager", "Sick leave | 10 | Line manager", "Study leave | 5 | Head of department"] },
      },
      { text: "Ask the people team about anything else.", page: 1 },
    ]);
  });

  it("joins wrapped text to its own row, and keeps the place of an empty cell", async () => {
    const rows = [["Expense", "Limit", "What to send"], ["Taxis to and\nfrom airports", "60", "A receipt"], ["Hotels", "", "The invoice for FIN-\n607 in full"], ["Internet", "30", "One bill"]];
    expect((await tables(placedTable(at, rows, 700, 36)))[0]!.rows).toEqual(["Taxis to and from airports | 60 | A receipt", "Hotels |  | The invoice for FIN-607 in full", "Internet | 30 | One bill"]);
  });

  it("carries a table on over the page, under its headings", async () => {
    const header: Placed = ["Northwind handbook", 50, 770];
    const [first, second] = await tables([header, ...placedTable(at, LEAVE)], [header, ...placedTable(at, [["Parental leave", "120", "People team"], ["Unpaid leave", "30", "Director"]])]);
    expect(first!.rows).toHaveLength(3);
    expect(second).toEqual({ head: "Leave type | Days | Who approves", rows: ["Parental leave | 120 | People team", "Unpaid leave | 30 | Director"] });
  });

  const lines = (x: number, texts: string[]): Placed[] => texts.map((t, i) => [t, x, 700 - i * 14]);
  it.each<[string, Placed[]]>([
    ["prose in two columns", [...lines(50, ["Every office has its own", "rules for visitors, and", "they apply from the first", "day of the visit."]), ...lines(320, ["The people team reviews", "them every year, after", "talking to each office", "and to its manager."])]],
    ["two addresses side by side", [...lines(50, ["Ama Owusu", "Ring Road", "Accra"]), ...lines(320, ["Northwind", "High Street", "Kumasi"])]],
    ["a numbered list", placedTable([50, 80], [["1.", "Open the form"], ["2.", "Fill it in"], ["3.", "Send it"]])],
    ["a list of contents", placedTable([50, 80, 400], [["1", "Welcome", "3"], ["2", "Leave", "7"], ["3", "Travel", "11"]])],
    ["a form to fill in", placedTable([50, 200], [["Name", "________"], ["Company", "________"], ["Host", "________"]])],
    ["rows with no headings", placedTable(at, [["uuid", "id", "key"], ["uuid", "owner", "link"], ["text", "name", "none"]])],
    ["headings that span columns", placedTable(at, [["Plan", "Price"], ["Starter", "10", "100"], ["Team", "25", "250"], ["Business", "60", "600"]]).map(([t, x, y]): Placed => [t === "Price" ? "Price in cedis for each of the plans" : t, x, y])],
  ])("leaves %s as text", async (_, page) => {
    const blocks = await read(page);
    expect(blocks.map((b) => b.table)).toEqual([undefined]);
    for (const [text] of page) expect(blocks[0]!.text).toContain(text);
  });

  it("gives up on a page made of very many pieces, quickly", async () => {
    const page = Array.from({ length: 12_000 }, (_, i): Placed => [`w${i}`, (i % 12) * 48 + 5, 795 - Math.floor(i / 12) * 0.79]);
    const started = Date.now();
    expect(await tables(page)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("tables a PDF marks with tags", () => {
  // Each cell is a piece of its own, with an id; the tree says which cell is where.
  const COLUMNS = [50, 200, 320];
  function tagged(rows: { text: string; column: number; role?: string; colSpan?: number; rowSpan?: number }[][]) {
    const pieces: Piece[] = [];
    const owners: string[] = [];
    const table: TagNode = {
      role: "Table",
      children: rows.map((row, r) => ({
        role: "TR",
        children: row.map(({ text, column, role = "TD", ...spans }) => {
          const id = `mc${pieces.length}`;
          pieces.push({ str: text, x: COLUMNS[column]!, y: 700 - r * 20, width: 40, size: 10, eol: true });
          owners.push(id);
          return { role, ...spans, children: [{ type: "content", id }] };
        }),
      })),
    };
    return { tree: { children: [{ role: "Document", children: [table] }] } as TagNode, pieces, owners };
  }
  const cells = (...texts: string[]) => texts.flatMap((text, column) => (text ? [{ text, column }] : []));
  const rowsOf = (t: ReturnType<typeof tagged>) => taggedTables(t.tree, t.pieces, t.owners)?.map((f) => f.rows);

  it("puts cells under their headings when the file leaves the empty ones out", () => {
    expect(rowsOf(tagged([cells("Region", "Q1", "Q2"), cells("Accra", "", "140"), cells("Kumasi", "80", "")]))).toEqual([[["Region", "Q1", "Q2"], ["Accra", "", "140"], ["Kumasi", "80", ""]]]);
  });

  it("follows cells that cover several columns or rows", () => {
    const rows = [[{ text: "Plan", column: 0 }, { text: "Price", column: 1, colSpan: 2 }], [{ text: "Team", column: 0, rowSpan: 2 }, { text: "25", column: 1 }, { text: "250", column: 2 }], [{ text: "30", column: 1 }, { text: "300", column: 2 }]];
    expect(rowsOf(tagged(rows))).toEqual([[["Plan", "Price", ""], ["Team", "25", "250"], ["Team", "30", "300"]]]);
  });

  it("says nothing when there are no tags, and passes over a page laid out with a table", () => {
    expect(taggedTables(null, [], [])).toBeNull();
    expect(rowsOf(tagged([cells("A long story. ".repeat(40), "Another one. ".repeat(40))]))).toEqual([]);
  });

  it("leaves a table with other text in the middle of it as text", () => {
    const t = tagged([cells("Region", "Q1"), cells("Accra", "120")]);
    t.owners[1] = "elsewhere";
    expect(rowsOf(t)).toEqual([]);
  });
});
