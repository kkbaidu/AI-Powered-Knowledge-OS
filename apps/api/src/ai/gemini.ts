import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { EMBEDDING_DIMENSIONS, normalize, type DocumentText, type EmbeddingProvider } from "./embeddings.js";

export const GEMINI_EMBEDDING_MODEL = "gemini-embedding-2";
const API_URL = "https://generativelanguage.googleapis.com/v1beta";
const BATCH_SIZE = 100; // texts per request
const RETRY_DELAYS_MS = [2_000, 8_000]; // for rate limits and overload, within one job

// Not shown to users, and it does not include their text.
export class EmbeddingRequestError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`Gemini embedding request failed with ${status}: ${detail.slice(0, 200)}`);
    this.name = "EmbeddingRequestError";
  }
}

const responseBody = z.object({
  embeddings: z.array(z.object({ values: z.array(z.number()).length(EMBEDDING_DIMENSIONS) })),
});

interface Options {
  apiKey: string;
  baseUrl?: string; // tests point it at a local server
  timeoutMs?: number;
  retryDelaysMs?: number[];
}

// Plain fetch instead of Google's SDK: one endpoint, and every byte we send is visible here.
export function createGeminiEmbeddings({
  apiKey,
  baseUrl = API_URL,
  timeoutMs = 30_000,
  retryDelaysMs = RETRY_DELAYS_MS,
}: Options): EmbeddingProvider {
  const url = `${baseUrl}/models/${GEMINI_EMBEDDING_MODEL}:batchEmbedContents`;

  async function request(texts: string[]): Promise<number[][]> {
    const body = JSON.stringify({
      requests: texts.map((text) => ({
        model: `models/${GEMINI_EMBEDDING_MODEL}`,
        content: { parts: [{ text }] },
        outputDimensionality: EMBEDDING_DIMENSIONS,
      })),
    });
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method: "POST",
        // The key goes in a header, not the URL, because URLs end up in logs.
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const { embeddings } = responseBody.parse(await res.json());
        if (embeddings.length !== texts.length) throw new Error("Gemini returned the wrong number of embeddings");
        return embeddings.map((e) => normalize(e.values));
      }
      const delay = retryDelaysMs[attempt];
      if ((res.status === 429 || res.status >= 500) && delay !== undefined) {
        const retryAfter = Number(res.headers.get("retry-after")) * 1000;
        await sleep(retryAfter > 0 && retryAfter <= 30_000 ? retryAfter : delay);
        continue;
      }
      throw new EmbeddingRequestError(res.status, await res.text());
    }
  }

  async function embed(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      vectors.push(...(await request(texts.slice(i, i + BATCH_SIZE))));
    }
    return vectors;
  }

  return {
    model: GEMINI_EMBEDDING_MODEL,
    // This model takes the task as part of the text, in the format Google documents.
    // Documents and questions are phrased differently, so they are embedded differently.
    embedDocuments: (items: DocumentText[]) =>
      embed(items.map(({ title, text }) => `title: ${title || "none"} | text: ${text}`)),
    embedQuery: async (question: string) => (await embed([`task: search result | query: ${question}`]))[0]!,
  };
}
