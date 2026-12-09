// The rest of Atlas depends on this, never on a vendor. Swapping Gemini for another model
// means a new implementation and processing every document again (see ADR-012).
export interface EmbeddingProvider {
  readonly model: string;
  // Returns one vector per item, in the same order, each of length EMBEDDING_DIMENSIONS.
  embedDocuments(items: DocumentText[]): Promise<number[][]>;
  embedQuery(question: string): Promise<number[]>;
}

export interface DocumentText {
  title: string | null; // "handbook.pdf > Refunds": tells the model what the text is about
  text: string;
}

// Fixed by the database column. 768 of Gemini's 3,072: a quarter of the storage, and the
// HNSW index allows at most 2,000. Google reports little loss in retrieval quality.
export const EMBEDDING_DIMENSIONS = 768;

// Scales a vector to length 1, so cosine distance only compares direction.
export function normalize(vector: number[]): number[] {
  const length = Math.hypot(...vector);
  if (!Number.isFinite(length) || length === 0) throw new Error("Cannot normalize an empty vector");
  return vector.map((v) => v / length);
}
