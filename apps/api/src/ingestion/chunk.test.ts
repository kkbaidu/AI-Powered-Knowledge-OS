import { describe, it, expect } from "vitest";
import { chunkBlocks, MAX_CHUNK, OVERLAP } from "./chunk.js";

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

  it("handles text without spaces and never cuts an emoji in half", () => {
    for (const text of ["x".repeat(10_000), "😀".repeat(5_000), "a" + "😀".repeat(5_000)]) {
      for (const { content } of chunkBlocks([{ text }])) {
        expect(content.length).toBeLessThanOrEqual(MAX_CHUNK);
        expect(Buffer.from(content).toString()).toBe(content); // half an emoji would become "�"
      }
    }
  });
});
