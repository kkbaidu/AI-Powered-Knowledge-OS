import type { Pool } from "pg";
import { keywordPhrases, keywordTerms } from "../search/keywords.js";

// Why keywords put a passage where they did: each word and name pair of the question, how many
// passages in the workspace have it, and a * where the passage itself has it. Rare (here, at
// most 2) is what makes a match count beside meaning (ADR-063, ADR-068).
export async function explainWords(pool: Pool, workspaceId: string, question: string, chunkId: string): Promise<string> {
  const counts = async (query: string, value: string) => {
    const { rows } = await pool.query<{ n: string; here: boolean }>(
      `select count(*) n, coalesce(bool_or(id = $3), false) here from document_chunks
       where workspace_id = $1 and replaced_at is null and search_vector @@ ${query}('simple', $2)`,
      [workspaceId, value, chunkId],
    );
    return `${value}:${rows[0]!.n}${rows[0]!.here ? "*" : ""}`;
  };
  const words = await Promise.all((keywordTerms(question) ?? []).map((t) => counts("plainto_tsquery", t)));
  const pairs = await Promise.all(keywordPhrases(question).map((p) => counts("phraseto_tsquery", p)));
  return [...words, ...pairs.map((p) => `"${p.replace(/:/, '":')}`)].join(" ");
}
