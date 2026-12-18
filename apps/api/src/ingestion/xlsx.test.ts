import { strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { xlsx, type TestCell } from "../test/files.js";
import { chunkBlocks, MAX_CHUNK } from "./chunk.js";
import { extractBlocks } from "./extract.js";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const read = (file: Uint8Array) => extractBlocks(XLSX, file);
const one = (rows: (TestCell[] | null)[], formats?: (number | string)[]) => read(xlsx([{ name: "Data", rows }], formats));

describe("xlsx", () => {
  it("writes rows under their headings, with numbers as the sheet shows them", async () => {
    expect(
      await one(
        [
          ["Item", "Price", "Rise", "From"],
          ["Beans & oats", { n: 1200, style: 1 }, { n: 0.06, style: 2 }, { n: 46447, style: 3 }],
          ["Milk", null, { n: 0.02, style: 2 }],
        ],
        [0, '"$"#,##0', 9, 14],
      ),
    ).toMatchObject([
      { section: "Data, rows 1–3 of 3", text: "Row | Item | Price | Rise | From\n2 | Beans & oats | $1,200 | 6% | 2027-03-01\n3 | Milk |  | 2%" },
    ]);
  });

  it("repeats the title and headings in every passage, covering each row once", async () => {
    const rows = Array.from({ length: 400 }, (_, i) => [`Branch number ${i + 5}`, i, "open every day"]);
    const chunks = chunkBlocks(await one([["Branches in 2027"], null, ["Branch", "Staff", "Hours"], ...rows]));

    expect(chunks.length).toBeGreaterThan(5);
    const seen: number[] = [];
    let next = 1;
    for (const chunk of chunks) {
      const [, from, to] = /^Data, rows (\d+)–(\d+) of 403$/.exec(chunk.section!)!;
      expect(Number(from)).toBe(next);
      next = Number(to) + 1;
      expect(chunk.content.startsWith("Branches in 2027\nRow | Branch | Staff | Hours\n")).toBe(true);
      expect(chunk.content.length).toBeLessThanOrEqual(MAX_CHUNK);
      seen.push(...[...chunk.content.matchAll(/^(\d+) \|/gm)].map((m) => Number(m[1])));
    }
    expect(next).toBe(404);
    expect(seen).toEqual(rows.map((_, i) => i + 4));
  });

  it("keeps sheets in their order and apart, and leaves hidden ones out", async () => {
    const blocks = await read(
      xlsx([
        { name: "Prices > 2027", rows: [["Item", "Cost"], ["Tea", 3]] },
        { name: "Old", state: "hidden", rows: [["Item", "Cost"], ["Tea", 2]] },
        { name: "Workings", state: "veryHidden", rows: [["x", "y"]] },
        { name: "Empty", rows: [] },
        { name: "Staff", rows: [["Name", "Team"], ["Ama", "Roasting"]] },
      ]),
    );
    expect(blocks.map((b) => b.section)).toEqual(["Prices › 2027, rows 1–2 of 2", "Staff, rows 1–2 of 2"]);
  });

  it("names columns by letter when nothing heads them", async () => {
    expect((await one([["Rent", 500], ["Power", 90]]))[0]!.text).toBe("Row | A | B\n1 | Rent | 500\n2 | Power | 90");
  });

  it("takes years as headings", async () => {
    expect((await one([["Branch", 2026, 2027], ["Accra", 10, 12]]))[0]!.text).toBe("Row | Branch | 2026 | 2027\n2 | Accra | 10 | 12");
  });

  it("gives a second table on the sheet its own headings", async () => {
    const blocks = await one([["Item", "Cost"], ["Tea", 3], null, ["Person", "Hours"], ["Ama", 40]]);
    expect(blocks).toMatchObject([
      { section: "Data, rows 1–2 of 5", text: "Row | Item | Cost\n2 | Tea | 3" },
      { section: "Data, rows 4–5 of 5", text: "Row | Person | Hours\n5 | Ama | 40" },
    ]);
  });

  it("puts a merged cell's value on each row it covers", async () => {
    const file = xlsx([{ name: "Data", rows: [["City", "Month", "Sales"], ["Accra", "Jan", 1], [null, "Feb", 2], ["Tema", "Jan", 3]], merges: ["A2:A3"] }]);
    expect((await read(file))[0]!.text).toContain("3 | Accra | Feb | 2");
  });

  it("writes a very wide table as each value beside its heading", async () => {
    const wide = Array.from({ length: 26 }, (_, i) => `A long column heading ${i}`);
    const [block] = await one([wide, [...Array(25).fill(null), "last"]]);
    expect(block!.text).toBe("Row 2: A long column heading 25: last");
  });

  it("reads text in runs, inline text, formula results, errors and yes/no", async () => {
    const file = xlsx([
      {
        name: "Data",
        rows: [
          ["Kind", "Value"],
          ["inline", { xml: `<c r="B2" t="inlineStr"><is><r><t>bold</t></r><r><t xml:space="preserve"> rest</t></r></is></c>` }],
          ["formula", { xml: `<c r="B3" t="str"><f>A1&amp;"x"</f><v>a &lt; b</v></c>` }],
          ["error", { xml: `<c r="B4" t="e"><f>1/0</f><v>#DIV/0!</v></c>` }],
          ["flag", { xml: `<c r="B5" t="b"><v>1</v></c>` }],
          ["styled only", { xml: `<c r="B6" s="0"/>` }],
        ],
      },
    ]);
    expect((await read(file))[0]!.text.split("\n").slice(1)).toEqual(["2 | inline | bold rest", "3 | formula | a < b", "4 | error | #DIV/0!", "5 | flag | TRUE", "6 | styled only"]);
  });

  it("leaves the pronunciation out of Japanese text", async () => {
    const parts = unzipSync(xlsx([{ name: "Data", rows: [["x"]] }]));
    parts["xl/sharedStrings.xml"] = strToU8(`<sst><si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si></sst>`);
    expect((await read(zipSync(parts)))[0]!.text).toBe("Row | A\n1 | 東京");
  });

  it("reads a file whose tags carry a prefix", async () => {
    const parts = unzipSync(xlsx([{ name: "Data", rows: [["Item", "Cost"], ["Tea", 3]] }]));
    for (const name of Object.keys(parts).filter((n) => !n.endsWith(".rels"))) {
      parts[name] = strToU8(Buffer.from(parts[name]!).toString().replace(/<(\/?)(?=[a-z])/gi, "<$1x:"));
    }
    expect((await read(zipSync(parts)))[0]!.text).toBe("Row | Item | Cost\n2 | Tea | 3");
  });

  it("refuses other zips, workbooks with nothing in them, and files that unpack to far too much", async () => {
    await expect(read(zipSync({ "word/document.xml": strToU8("<w:document/>") }))).rejects.toMatchObject({ reason: "unreadable_file" });
    await expect(read(xlsx([{ name: "Empty", rows: [] }]))).rejects.toThrow();
    const bomb = zipSync({ "xl/workbook.xml": strToU8("<workbook/>"), "xl/sharedStrings.xml": new Uint8Array(60 * 1024 * 1024) });
    await expect(read(bomb)).rejects.toMatchObject({ reason: "too_much_text" });
    // Small as a file: one long string that thousands of cells point to.
    const long = "word ".repeat(400);
    const repeated = Array.from({ length: 6_000 }, () => [{ xml: `<c t="s"><v>0</v></c>` }]);
    await expect(read(xlsx([{ name: "Data", rows: [[long], ...repeated] }]))).rejects.toMatchObject({ reason: "too_much_text" });
  });
});
