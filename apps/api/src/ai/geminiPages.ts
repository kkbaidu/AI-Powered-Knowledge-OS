import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { API_URL, GEMINI_CHAT_MODEL } from "./geminiChat.js";

// Reads the text of scanned PDF pages from their images (ADR-048). A PDF of a few pages
// goes in; the text of each page comes out, in order, "" where a page holds nothing legible.
export interface PageReader {
  model: string;
  read(pdf: Uint8Array, pageCount: number): Promise<string[]>;
}

// Not shown to users, and it contains none of their text.
export class PageReadError extends Error {
  constructor(readonly reason: "unavailable" | "blocked" | "incomplete" | "bad_response", detail: string) {
    super(`Gemini page reading failed (${reason}): ${detail.slice(0, 200)}`);
    this.name = "PageReadError";
  }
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

const responseBody = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })) }).optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
});
const transcript = z.object({ pages: z.array(z.object({ page: z.number().int(), text: z.string() })) });

interface Options {
  apiKey: string;
  baseUrl?: string; // tests point it at a local server
  timeoutMs?: number;
  retryDelaysMs?: number[];
}

export function createGeminiPageReader({
  apiKey,
  baseUrl = API_URL,
  timeoutMs = 120_000,
  retryDelaysMs = [2_000, 8_000],
}: Options): PageReader {
  const url = `${baseUrl}/models/${GEMINI_CHAT_MODEL}:generateContent`;
  return {
    model: GEMINI_CHAT_MODEL,
    async read(pdf, pageCount) {
      const body = JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [{ inlineData: { mimeType: "application/pdf", data: Buffer.from(pdf).toString("base64") } }, { text: PROMPT(pageCount) }],
          },
        ],
        generationConfig: {
          temperature: 0, // a transcript, not a composition
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          // About 1,000 tokens a dense page; room for 10 of them.
          maxOutputTokens: 16_384,
          thinkingConfig: { thinkingLevel: "MINIMAL" },
        },
      });

      for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const delay = retryDelaysMs[attempt];
          if ((res.status === 429 || res.status >= 500) && delay !== undefined) {
            await sleep(delay);
            continue;
          }
          throw new PageReadError("unavailable", `HTTP ${res.status}: ${await res.text()}`);
        }

        const parsed = responseBody.safeParse(await res.json());
        if (!parsed.success) throw new PageReadError("bad_response", parsed.error.message);
        const { candidates, promptFeedback } = parsed.data;
        if (promptFeedback?.blockReason) throw new PageReadError("blocked", promptFeedback.blockReason);
        const candidate = candidates?.[0];
        if (candidate?.finishReason !== "STOP") {
          throw new PageReadError(candidate?.finishReason === "MAX_TOKENS" ? "incomplete" : "blocked", candidate?.finishReason ?? "no candidate");
        }
        const json = (candidate.content?.parts ?? [])
          .filter((p) => !p.thought)
          .map((p) => p.text ?? "")
          .join("");
        let pages: z.infer<typeof transcript>["pages"];
        try {
          pages = transcript.parse(JSON.parse(json)).pages;
        } catch (err) {
          throw new PageReadError("bad_response", String(err));
        }
        // By the page number the model gave, not the array position: an entry it skipped
        // must not shift every later page onto the wrong number.
        const byPage = new Map(pages.map((p) => [p.page, p.text]));
        return Array.from({ length: pageCount }, (_, i) => byPage.get(i + 1) ?? "");
      }
    },
  };
}
