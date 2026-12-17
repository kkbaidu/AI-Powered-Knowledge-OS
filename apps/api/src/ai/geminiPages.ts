import { z } from "zod";
import { createGeminiRead, GeminiReadError, READ_MODEL, type ReadOptions } from "./geminiRead.js";

export { GeminiReadError as PageReadError } from "./geminiRead.js";

// Reads the text of scanned PDF pages from their images (ADR-048). A PDF of a few pages
// goes in; the text of each page comes out, in order, "" where a page holds nothing legible.
export interface PageReader {
  model: string;
  read(pdf: Uint8Array, pageCount: number): Promise<string[]>;
}

const PROMPT = (n: number) =>
  [
    `This PDF has ${n} scanned page${n === 1 ? "" : "s"}. Transcribe the text of each page exactly as it is written.`,
    "Keep the reading order, and put a blank line between paragraphs. Write a table's rows one per line, cells separated by ' | '.",
    "Do not summarize, translate, correct or add anything, and do not describe images.",
    `Return one entry for each page, numbered 1 to ${n}. A page with no legible text gets an empty string.`,
  ].join("\n");

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    pages: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { page: { type: "INTEGER" }, text: { type: "STRING" } }, required: ["page", "text"] },
    },
  },
  required: ["pages"],
};

const transcript = z.object({ pages: z.array(z.object({ page: z.number().int(), text: z.string() })) });

export function createGeminiPageReader(options: ReadOptions): PageReader {
  const read = createGeminiRead(options);
  return {
    model: READ_MODEL,
    async read(pdf, pageCount) {
      const answer = await read({
        file: { mimeType: "application/pdf", data: pdf },
        prompt: PROMPT(pageCount),
        responseSchema: RESPONSE_SCHEMA,
        // About 1,000 tokens a dense page; room for 10 of them.
        maxOutputTokens: 16_384,
      });
      const parsed = transcript.safeParse(answer);
      if (!parsed.success) throw new GeminiReadError("bad_response", parsed.error.message);
      // By the page number the model gave, not the array position: an entry it skipped
      // must not shift every later page onto the wrong number.
      const byPage = new Map(parsed.data.pages.map((p) => [p.page, p.text]));
      return Array.from({ length: pageCount }, (_, i) => byPage.get(i + 1) ?? "");
    },
  };
}
