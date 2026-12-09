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

// Gives chosen texts chosen meanings: any text containing one of the phrases points along
// that phrase's axis, so "money back" and "refunds" can mean the same thing with no shared
// word. Other texts get unrelated vectors.
export function createTopicEmbeddings(topics: string[][], model = "fake") {
  const vectorFor = (text: string) => {
    const lower = text.toLowerCase();
    const axis = topics.findIndex((phrases) => phrases.some((p) => lower.includes(p)));
    if (axis < 0) return fakeVector(text);
    return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === axis ? 1 : 0));
  };
  return {
    model,
    embedDocuments: async (items: DocumentText[]) => items.map((item) => vectorFor(item.text)),
    embedQuery: async (question: string) => vectorFor(question),
  } satisfies EmbeddingProvider;
}
