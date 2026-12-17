import type { PageReader } from "../ai/geminiPages.js";
import type { ScannedPages } from "./extract.js";
import { cleanText, type Block } from "./text.js";

// The text of scanned pages, read from their images a batch at a time, as one block per
// page with its real page number: the same shape a PDF's text pages have.
export async function readScans(reader: PageReader, scanned: ScannedPages[]): Promise<Block[]> {
  const blocks: Block[] = [];
  for (const batch of scanned) {
    const texts = await reader.read(batch.pdf, batch.pages.length);
    texts.forEach((text, i) => {
      const clean = cleanText(text).trim();
      if (clean) blocks.push({ text: clean, page: batch.pages[i]! });
    });
  }
  return blocks;
}

// Text pages and read pages together, in page order. Blocks without a page keep their place.
export function byPage(blocks: Block[]): Block[] {
  return blocks
    .map((block, i) => ({ block, i }))
    .sort((a, b) => (a.block.page ?? 0) - (b.block.page ?? 0) || a.i - b.i)
    .map(({ block }) => block);
}
