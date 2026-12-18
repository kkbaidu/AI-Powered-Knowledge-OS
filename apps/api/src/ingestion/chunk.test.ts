import { describe, it, expect } from "vitest";
import { chunkBlocks, MAX_CHUNK, MAX_ROW_VECTORS, OVERLAP } from "./chunk.js";

const sentences = (n: number) => Array.from({ length: n }, (_, i) => `Sentence number ${i} ends here.`).join(" ");

describe("chunkBlocks", () => {
  it("puts short paragraphs of one section together", () => {
    expect(chunkBlocks([{ text: "a", page: 1 }, { text: "b", page: 2 }])).toEqual([
      { content: "a\n\nb", section: null, page: 1 },
    ]);
  });

  it("starts a new chunk, without overlap, at a new section", () => {
    expect(chunkBlocks([{ text: "a", section: "A" }, { text: "b", section: "B" }]).map((c) => c.content)).toEqual([
      "a",
      "b",
    ]);
  });

  it("splits long text at sentence ends, overlaps, and loses nothing", () => {
    const chunks = chunkBlocks([{ text: sentences(500) }]);

    expect(chunks.length).toBeGreaterThan(5);
    for (const { content } of chunks) {
      expect(content.length).toBeLessThanOrEqual(MAX_CHUNK);
      expect(content.endsWith("here.")).toBe(true);
    }
    for (let i = 1; i < chunks.length; i++) {
      const overlap = chunks[i]!.content.split("\n\n")[0]!;
      expect(overlap.length).toBeGreaterThan(OVERLAP / 2);
      expect(chunks[i - 1]!.content.endsWith(overlap)).toBe(true);
    }
    const all = chunks.map((c) => c.content).join(" ");
    for (let i = 0; i < 500; i++) expect(all).toContain(`Sentence number ${i} ends here.`);
  });

  describe("tables", () => {
    const head = "| Topic | Limit |\n| --- | --- |";
    const table = (rows: string[], section = "Limits") => ({ text: [head, ...rows].join("\n"), section, table: { head, rows } });

    it("makes passages of whole rows that each repeat the headings, with every row to embed alone", () => {
      const rows = Array.from({ length: 60 }, (_, i) => `| Topic ${i} | ${"a limit ".repeat(8)}${i} |`);
      const chunks = chunkBlocks([table(rows)]);

      expect(chunks.length).toBeGreaterThan(2);
      for (const chunk of chunks) {
        expect(chunk.content.startsWith(`${head}\n| Topic`)).toBe(true);
        expect(chunk.content.length).toBeLessThanOrEqual(MAX_CHUNK);
        expect(chunk.section).toBe("Limits");
      }
      expect(chunks.flatMap((c) => c.content.split("\n").slice(2))).toEqual(rows); // all of them, once, in order
      expect(chunks.flatMap((c) => c.rowTexts!)).toEqual(rows.map((r) => `${head}\n${r}`));
    });

    it("keeps the text around a table out of it, with nothing repeated", () => {
      const chunks = chunkBlocks([{ text: "Before.", section: "Limits" }, table(["| a | 1 |"]), { text: "After.", section: "Limits" }]);
      expect(chunks.map((c) => c.content)).toEqual(["Before.", `${head}\n| a | 1 |`, "After."]);
    });

    it("stops giving rows their own vectors in a document with very many", () => {
      const chunks = chunkBlocks([table(Array.from({ length: 5_000 }, (_, i) => `| ${i} | ${i} |`))]);
      const embedded = chunks.reduce((n, c) => n + (c.rowTexts?.length ?? 0), 0);
      expect(embedded).toBeGreaterThan(MAX_ROW_VECTORS / 2);
      expect(embedded).toBeLessThanOrEqual(MAX_ROW_VECTORS);
      expect(chunks.at(-1)!.content).toContain("| 4999 | 4999 |");
    });

    it("reads a table with a very long row or very long headings like any other text", () => {
      for (const block of [table([`| a | ${"long ".repeat(1_000)}|`]), { text: "x".repeat(3_000), table: { head: "x".repeat(2_990), rows: ["| a |"] } }]) {
        const chunks = chunkBlocks([block]);
        expect(chunks.length).toBeGreaterThan(1);
        for (const c of chunks) expect([c.content.length <= MAX_CHUNK, c.rowTexts]).toEqual([true, undefined]);
      }
    });
  });

  it("handles text without spaces and never cuts an emoji in half", () => {
    for (const text of ["x".repeat(10_000), "😀".repeat(5_000), "a" + "😀".repeat(5_000)]) {
      for (const { content } of chunkBlocks([{ text }])) {
        expect(content.length).toBeLessThanOrEqual(MAX_CHUNK);
        expect(Buffer.from(content).toString()).toBe(content); // half an emoji would become "�"
      }
    }
  });
});
