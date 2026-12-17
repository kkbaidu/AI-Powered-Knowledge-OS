import { describe, expect, it } from "vitest";
import { createFakePageReader } from "../test/pageReader.js";
import { byPage, readScans } from "./readScans.js";

const batch = (pages: number[]) => ({ pages, pdf: new Uint8Array() });

describe("readScans", () => {
  it("gives each page read its real page number, batch by batch", async () => {
    const reader = createFakePageReader();
    expect(await readScans(reader, [batch([2, 5]), batch([9])])).toEqual([
      { text: "Read from the image: page 1 of 2", page: 2 },
      { text: "Read from the image: page 2 of 2", page: 5 },
      { text: "Read from the image: page 1 of 1", page: 9 },
    ]);
    expect(reader.calls).toEqual([2, 1]);
  });

  it("drops pages with nothing legible, and cleans what the model sends", async () => {
    const reader = createFakePageReader((page) => (page === 1 ? "  \n " : "Clause 4\u0000 applies.\r\n"));
    expect(await readScans(reader, [batch([3, 4])])).toEqual([{ text: "Clause 4 applies.", page: 4 }]);
  });
});

describe("byPage", () => {
  it("puts read pages between text pages, keeping order within a page", () => {
    expect(
      byPage([
        { text: "one", page: 1 },
        { text: "three a", page: 3 },
        { text: "three b", page: 3 },
        { text: "two (read)", page: 2 },
      ]).map((b) => b.text),
    ).toEqual(["one", "two (read)", "three a", "three b"]);
  });
});
