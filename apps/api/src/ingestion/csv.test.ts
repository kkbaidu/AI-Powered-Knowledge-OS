import { describe, expect, it } from "vitest";
import { extractBlocks } from "./extract.js";

const read = async (content: string | Buffer) => (await extractBlocks("text/csv", Buffer.from(content as string)))[0]!;

describe("csv", () => {
  it("reads quoted cells, with commas, quotes and line breaks in them", async () => {
    expect(await read('\ufeffItem,Note,Cost\r\n"Beans, dark","Says ""fresh""\nand is",12.50\r\n')).toMatchObject({
      section: "Rows 1–2 of 2",
      text: 'Row | Item | Note | Cost\n2 | Beans, dark | Says "fresh" and is | 12.50',
    });
  });

  it("keeps a cell's own bars from looking like the end of a cell", async () => {
    expect((await read("Item,Note\nTea,a | b |")).text).toBe("Row | Item | Note\n2 | Tea | a / b /");
  });

  it("finds the separator", async () => {
    for (const s of [";", "\t", "|"]) expect((await read(`Item${s}Cost\nTea${s}3,50`)).text).toBe("Row | Item | Cost\n2 | Tea | 3,50");
  });

  it("numbers rows as a spreadsheet would, counting empty ones", async () => {
    expect((await read("Item,Cost\n\n,\nTea,3")).text).toBe("Row | Item | Cost\n4 | Tea | 3");
  });

  it("reads the encoding Excel saves in on Windows", async () => {
    expect((await read(Buffer.from("Item,Cost\nCaf\xe9,\x803", "latin1"))).text).toContain("Café | €3");
  });
});
