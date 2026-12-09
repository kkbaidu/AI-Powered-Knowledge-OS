import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { DocumentText, EmbeddingProvider } from "../ai/embeddings.js";

// Remembers vectors on disk, keyed by model and exact input, so re-running the evaluation
// embeds only what changed. Saves money and free-tier quota, and makes runs repeatable.
export async function cacheEmbeddings(inner: EmbeddingProvider, file: string): Promise<EmbeddingProvider & { misses: () => number }> {
  const cache = new Map<string, number[]>();
  try {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line) continue;
      const { key, vector } = JSON.parse(line) as { key: string; vector: number[] };
      cache.set(key, vector);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await mkdir(dirname(file), { recursive: true });
  let misses = 0;

  const keyOf = (kind: string, text: string) =>
    createHash("sha256").update(`${inner.model}\0${kind}\0${text}`).digest("hex");
  async function remember(key: string, vector: number[]) {
    cache.set(key, vector);
    await appendFile(file, `${JSON.stringify({ key, vector })}\n`);
  }

  return {
    model: inner.model,
    misses: () => misses,
    async embedDocuments(items: DocumentText[]) {
      const keys = items.map((item) => keyOf("document", `${item.title ?? ""}\0${item.text}`));
      // Each missing text once, even if the request repeats it.
      const missing = new Map<string, DocumentText>();
      keys.forEach((key, i) => cache.has(key) || missing.set(key, items[i]!));
      if (missing.size > 0) {
        misses += missing.size;
        const vectors = await inner.embedDocuments([...missing.values()]);
        for (const [i, key] of [...missing.keys()].entries()) await remember(key, vectors[i]!);
      }
      return keys.map((key) => cache.get(key)!);
    },
    async embedQuery(question: string) {
      const key = keyOf("query", question);
      if (!cache.has(key)) {
        misses += 1;
        await remember(key, await inner.embedQuery(question));
      }
      return cache.get(key)!;
    },
  };
}
