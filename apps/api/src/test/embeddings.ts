import { createHash } from "node:crypto";
import { EMBEDDING_DIMENSIONS, normalize, type DocumentText, type EmbeddingProvider } from "../ai/embeddings.js";

// The same text always gets the same vector, and different texts get unrelated ones.
// Says nothing about meaning; tests that need it control the vectors themselves.
export function fakeVector(text: string): number[] {
  const values: number[] = [];
  for (let i = 0; values.length < EMBEDDING_DIMENSIONS; i++) {
    for (const byte of createHash("sha256").update(`${i}:${text}`).digest()) values.push(byte - 127.5);
  }
  return normalize(values.slice(0, EMBEDDING_DIMENSIONS));
}

export function createFakeEmbeddings() {
  const calls: DocumentText[][] = [];
  return {
    model: "fake",
    calls,
    async embedDocuments(items: DocumentText[]) {
      calls.push(items);
      return items.map((item) => fakeVector(item.text));
    },
    async embedQuery(question: string) {
      return fakeVector(question);
    },
  } satisfies EmbeddingProvider & { calls: DocumentText[][] };
}
