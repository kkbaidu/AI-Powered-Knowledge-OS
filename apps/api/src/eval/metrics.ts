// Scores for the retrieval and answer evaluation. Pure functions, so they are unit tested.

// 1-based position of the first relevant result, or null if none is relevant.
export function firstRelevantRank<T>(results: T[], isRelevant: (result: T) => boolean): number | null {
  const index = results.findIndex(isRelevant);
  return index === -1 ? null : index + 1;
}

export interface RetrievalScores {
  questions: number;
  // Share of questions with a relevant chunk in the top k ("recall@k", one relevant chunk
  // is enough: the answer needs only one).
  hitAt: Record<number, number>;
  // Mean reciprocal rank: 1 if the first result is relevant, 1/2 if the second, 0 if none.
  // Rewards putting the right chunk first, which matters because the model reads in order.
  mrr: number;
}

export function retrievalScores(ranks: (number | null)[], ks: number[] = [1, 3, 8]): RetrievalScores {
  const n = ranks.length;
  const share = (count: number) => (n === 0 ? 0 : round(count / n));
  return {
    questions: n,
    hitAt: Object.fromEntries(ks.map((k) => [k, share(ranks.filter((r) => r !== null && r <= k).length)])),
    mrr: n === 0 ? 0 : round(ranks.reduce<number>((sum, r) => sum + (r ? 1 / r : 0), 0) / n),
  };
}

export interface CutoffRow {
  maxDistance: number;
  answerableKept: number; // share of answerable questions whose relevant chunk survives
  unanswerableRejected: number; // share of unanswerable questions left with no vector result
}

// What a vector-distance cutoff would do. For an answerable question what matters is the
// distance of its relevant chunk; for an unanswerable one, the distance of its nearest chunk
// (if even that is beyond the cutoff, the model gets nothing by meaning).
export function cutoffTable(relevantDistances: (number | null)[], nearestUnanswerable: number[], cutoffs: number[]): CutoffRow[] {
  const share = (count: number, total: number) => (total === 0 ? 0 : round(count / total));
  return cutoffs.map((maxDistance) => ({
    maxDistance,
    answerableKept: share(relevantDistances.filter((d) => d !== null && d <= maxDistance).length, relevantDistances.length),
    unanswerableRejected: share(nearestUnanswerable.filter((d) => d > maxDistance).length, nearestUnanswerable.length),
  }));
}

export interface AnswerCase {
  answerable: boolean;
  refused: boolean; // the answer says it could not find it
  cited: number; // citations in the answer
  citedRelevant: number; // of those, pointing at a relevant chunk
  claims?: number; // sentences stating a fact, as the grounding check judged them
  supportedClaims?: number; // of those, supported by their own citations
}

export interface AnswerScores {
  answered: number; // answerable questions that got an answer, not a refusal
  correctRefusals: number; // unanswerable questions that were refused
  citedRelevantSource: number; // answered questions citing at least one relevant chunk
  citationPrecision: number; // relevant citations / all citations, over answered questions
  fullySupported: number; // answered questions with every claim supported (the release's 90% target)
  supportedSentences: number; // supported claims / all claims, over answered questions
}

export function answerScores(cases: AnswerCase[]): AnswerScores {
  const answerable = cases.filter((c) => c.answerable);
  const unanswerable = cases.filter((c) => !c.answerable);
  const answered = answerable.filter((c) => !c.refused);
  const cited = answered.reduce((sum, c) => sum + c.cited, 0);
  const share = (count: number, total: number) => (total === 0 ? 0 : round(count / total));
  return {
    answered: share(answered.length, answerable.length),
    correctRefusals: share(unanswerable.filter((c) => c.refused).length, unanswerable.length),
    citedRelevantSource: share(answered.filter((c) => c.citedRelevant > 0).length, answered.length),
    citationPrecision: share(answered.reduce((sum, c) => sum + c.citedRelevant, 0), cited),
    fullySupported: share(answered.filter((c) => c.claims !== undefined && c.claims > 0 && c.supportedClaims === c.claims).length, answered.length),
    supportedSentences: share(
      answered.reduce((sum, c) => sum + (c.supportedClaims ?? 0), 0),
      answered.reduce((sum, c) => sum + (c.claims ?? 0), 0),
    ),
  };
}

export { isRefusal } from "../chat/grounding.js";

const round = (x: number) => Math.round(x * 1000) / 1000;
