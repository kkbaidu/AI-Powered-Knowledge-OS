// Reciprocal Rank Fusion. Vector distances and keyword scores are on different scales and
// cannot be added, but ranks can: an item scores 1 / (k + rank) in each list it appears in.
// k = 60 is the value from the original paper (Cormack et al., 2009); it keeps one first
// place from outweighing steady agreement between both lists.
export const RRF_K = 60;

export function fuseRankings(rankings: string[][], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1)));
  }
  return new Map([...scores].sort((a, b) => b[1] - a[1]));
}
