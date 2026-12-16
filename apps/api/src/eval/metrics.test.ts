import { describe, it, expect } from "vitest";
import { answerScores, cutoffTable, firstRelevantRank, isRefusal, retrievalScores } from "./metrics.js";

describe("retrieval scores", () => {
  it("finds the first relevant result", () => {
    expect(firstRelevantRank(["a", "b", "c"], (x) => x !== "a")).toBe(2);
    expect(firstRelevantRank(["a"], () => false)).toBeNull();
  });

  it("computes hit rates at k and mean reciprocal rank", () => {
    // ranks 1, 2, 5 and a miss: hit@1 = 1/4, hit@3 = 2/4, hit@8 = 3/4,
    // MRR = (1 + 1/2 + 1/5 + 0) / 4 = 0.425
    expect(retrievalScores([1, 2, 5, null])).toEqual({ questions: 4, hitAt: { 1: 0.25, 3: 0.5, 8: 0.75 }, mrr: 0.425 });
    expect(retrievalScores([])).toEqual({ questions: 0, hitAt: { 1: 0, 3: 0, 8: 0 }, mrr: 0 });
  });
});

describe("cutoff table", () => {
  it("shows what each distance cutoff keeps and rejects, with the boundary included", () => {
    expect(cutoffTable([0.2, 0.4, null], [0.35, 0.5], [0.3, 0.4])).toEqual([
      { maxDistance: 0.3, answerableKept: 0.333, unanswerableRejected: 1 },
      { maxDistance: 0.4, answerableKept: 0.667, unanswerableRejected: 0.5 },
    ]);
  });
});

describe("answer scores", () => {
  it("separates answering, refusing and citing", () => {
    const scores = answerScores([
      { answerable: true, refused: false, cited: 2, citedRelevant: 1, claims: 2, supportedClaims: 2 },
      { answerable: true, refused: false, cited: 1, citedRelevant: 0, claims: 3, supportedClaims: 1 },
      { answerable: true, refused: true, cited: 0, citedRelevant: 0 },
      { answerable: false, refused: true, cited: 0, citedRelevant: 0 },
      { answerable: false, refused: false, cited: 1, citedRelevant: 0 },
    ]);
    expect(scores).toEqual({
      answered: 0.667,
      correctRefusals: 0.5,
      citedRelevantSource: 0.5,
      citationPrecision: 0.333,
      fullySupported: 0.5, // the first: 2 of 2 claims
      supportedSentences: 0.6, // 3 of 5 claims
    });
  });

  it("recognises refusals without mistaking answers for them", () => {
    for (const refusal of [
      "I could not find the answer to your question in the documents.",
      "I couldn't find anything about that in the documents you can access.",
      "The documents do not mention a refund policy.",
      "This is not covered in the sources.",
    ]) {
      expect(isRefusal(refusal), refusal).toBe(true);
    }
    for (const answer of ["Run `pnpm test` [1].", "Tokens are found in the cookie [2].", "It cannot be found by name in MinIO [1].", "You can find the commands in the README [1]."]) {
      expect(isRefusal(answer), answer).toBe(false);
    }
  });
});
