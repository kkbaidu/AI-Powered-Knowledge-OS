import type { PageReader } from "../ai/geminiPages.js";

// Stands in for the model that reads scanned pages. `calls` holds each batch's page count.
export function createFakePageReader(text = (page: number, of: number) => `Read from the image: page ${page} of ${of}`) {
  const calls: number[] = [];
  const reader: PageReader & { calls: number[] } = {
    model: "fake",
    calls,
    async read(_pdf, pageCount) {
      calls.push(pageCount);
      return Array.from({ length: pageCount }, (_, i) => text(i + 1, pageCount));
    },
  };
  return reader;
}
