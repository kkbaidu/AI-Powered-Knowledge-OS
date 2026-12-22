// Measures retrieval and answer quality on the repository's own docs. Needs the database
// from the Quick start and GEMINI_API_KEY; not part of CI, because it calls Gemini.
//
//   pnpm --filter @atlas/api eval              retrieval only (embeddings are cached)
//   pnpm --filter @atlas/api eval --answers    also asks the chat model every question
//   pnpm --filter @atlas/api eval --json out.json
//   pnpm --filter @atlas/api eval --explain    why keywords put a question below meaning alone
//   pnpm --filter @atlas/api eval --judge      a second opinion on the labels, from the chat model
//
// It builds a throwaway organization, uploads the docs, processes them like the worker,
// runs every question, prints the scores and deletes the organization again.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { createGeminiEmbeddings } from "../ai/gemini.js";
import { createGeminiChat } from "../ai/geminiChat.js";
import { insertConversation } from "../chat/chat.repository.js";
import { answerQuestion } from "../chat/chat.service.js";
import type { Grounding } from "../chat/grounding.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { documentChunks, documents } from "../db/schema/index.js";
import { DEFAULT_ROLES } from "../db/seed-data.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { createPostgresPool } from "../infra/postgres.js";
import { processDocument } from "../ingestion/processDocument.js";
import { logger } from "../logger.js";
import { searchByKeywords, searchByVector } from "../search/search.repository.js";
import { search } from "../search/search.service.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { cacheEmbeddings } from "./cachedEmbeddings.js";
import { explainWords } from "./explain.js";
import { judgePassages } from "./judge.js";
import {
  answerScores,
  cutoffTable,
  firstRelevantRank,
  isRefusal,
  retrievalScores,
  type AnswerCase,
} from "./metrics.js";
import { EXCLUDED, QUESTIONS, type EvalQuestion } from "./questions.js";

const TOP_K = 8; // what chat gives the model
const worse = (hybrid: number | null, meaning: number | null) => meaning !== null && (hybrid === null || hybrid > meaning);
const CUTOFFS = [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7];
const REPO = new URL("../../../../", import.meta.url);
// fileURLToPath, not URL.pathname: the latter keeps %20 for spaces in folder names.
const CACHE = fileURLToPath(new URL("../../.eval-cache/embeddings.jsonl", import.meta.url));

const { values: args } = parseArgs({
  options: { answers: { type: "boolean", default: false }, explain: { type: "boolean", default: false }, judge: { type: "boolean", default: false }, json: { type: "string" }, pause: { type: "string", default: "4000" } },
});

async function main() {
  const apiKey = config.gemini.apiKey;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set: the evaluation needs real embeddings");
  logger.level = "warn"; // the per-answer info lines would drown the report

  const pool = createPostgresPool(config.postgres);
  const db = createDb(pool);
  const fixtures = tenantFixtures(db);
  try {
    await seedPermissions(db);
    const embedder = await cacheEmbeddings(createGeminiEmbeddings({ apiKey, retryDelaysMs: [15_000, 30_000, 60_000] }), CACHE);
    const { owner, orgId } = await fixtures.orgOwnedByNewUser("Atlas evaluation");
    const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Docs", visibility: "organization" });
    const viewer = { organizationId: orgId, userId: owner.userId, permissions: new Set<string>(DEFAULT_ROLES.Owner) };
    const scope = { viewer, workspaceId: workspace.id };

    // 1. The corpus, processed exactly as the worker would.
    const storage = createMemoryStorage();
    const files = ["README.md", ...(await readdir(new URL("docs/adr/", REPO))).filter((f) => f.endsWith(".md") && !EXCLUDED.has(f)).sort().map((f) => `docs/adr/${f}`)];
    for (const path of files) {
      const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, owner.userId, {
        name: path.split("/").at(-1)!,
        content: await readFile(new URL(path, REPO)),
      });
      await processDocument({ db, storage, embedder }, doc.id);
      const [saved] = await db.select({ status: documents.status }).from(documents).where(eq(documents.id, doc.id));
      if (saved?.status !== "ready") throw new Error(`${path} was not processed: ${saved?.status}`);
    }
    const chunks = await db
      .select({ id: documentChunks.id, content: documentChunks.content, document: documents.name })
      .from(documentChunks)
      .innerJoin(documents, eq(documents.id, documentChunks.documentId))
      .where(eq(documentChunks.workspaceId, workspace.id));
    const chunkById = new Map(chunks.map((c) => [c.id, c]));
    console.log(`Corpus: ${files.length} documents, ${chunks.length} chunks. Embedded now: ${embedder.misses()} (rest cached).`);

    // 2. Every label must still point at some chunk.
    const matches = (question: EvalQuestion, chunk: { document: string; content: string }) =>
      question.relevant.some((l) => l.document === chunk.document && chunk.content.toLowerCase().includes(l.contains.toLowerCase()));
    // Every label, not just one per question: a question can accept several passages.
    const broken = QUESTIONS.flatMap((qn) => qn.relevant.filter((l) => !chunks.some((c) => matches({ ...qn, relevant: [l] }, c))).map((l) => `${qn.id} (${l.contains})`));
    if (broken.length > 0) throw new Error(`Labels match no chunk: ${broken.join(", ")}`);

    // 3. Retrieval: the same question through vectors alone, keywords alone, and hybrid.
    const rows = [];
    for (const qn of QUESTIONS) {
      const vector = await embedder.embedQuery(qn.question);
      const [byMeaning, byKeywords] = await db.transaction(async (tx) =>
        Promise.all([searchByVector(tx, scope, vector, embedder.model), searchByKeywords(tx, scope, qn.question)]),
      );
      const hybrid = (await search({ db, embedder }, scope, { query: qn.question, limit: TOP_K })).results;
      const relevant = (c: { id: string } | { chunkId: string }) => matches(qn, chunkById.get("id" in c ? c.id : c.chunkId)!);
      rows.push({
        id: qn.id,
        kind: qn.kind,
        rank: {
          meaning: firstRelevantRank(byMeaning.slice(0, TOP_K), relevant),
          keywords: firstRelevantRank(byKeywords.slice(0, TOP_K), relevant),
          hybrid: firstRelevantRank(hybrid, relevant),
        },
        relevantDistance: byMeaning.find(relevant)?.distance ?? null,
        nearestDistance: byMeaning[0]?.distance ?? null,
        // What the judge reads: what search returned, then any labelled passage it didn't.
        candidates: [...new Set([...hybrid.map((r) => r.chunkId), ...chunks.filter(relevant).map((c) => c.id)])],
        top: hybrid.slice(0, 3).map((r) => `${r.document.name} > ${r.section?.split(" > ").at(-1) ?? ""}`),
        // Keywords made it worse than meaning alone: what the passage ranked first matched.
        ...(args.explain && worse(firstRelevantRank(hybrid, relevant), firstRelevantRank(byMeaning.slice(0, TOP_K), relevant)) && hybrid[0]
          ? { question: qn.question, first: `${hybrid[0].document.name} (${hybrid[0].matchedBy.join("+")})`, words: await explainWords(pool, workspace.id, qn.question, hybrid[0].chunkId) }
          : {}),
      });
    }
    const answerable = rows.filter((r) => r.kind !== "unanswerable");
    const unanswerable = rows.filter((r) => r.kind === "unanswerable");
    const retrieval = Object.fromEntries(
      (["meaning", "keywords", "hybrid"] as const).flatMap((method) =>
        (["meaning", "keyword", "table"] as const).map((kind) => [
          `${method} on ${kind} questions`,
          retrievalScores(answerable.filter((r) => r.kind === kind).map((r) => r.rank[method])),
        ]),
      ),
    );
    console.log("\nRetrieval (answerable questions, top 8):");
    console.table(Object.fromEntries(Object.entries(retrieval).map(([k, s]) => [k, { n: s.questions, "hit@1": s.hitAt[1], "hit@3": s.hitAt[3], "hit@8": s.hitAt[8], MRR: s.mrr }])));
    for (const r of rows.filter((r) => "words" in r)) console.log(`Worse than meaning alone: ${r.id}, ${JSON.stringify(r.rank)}\n  ${r.question}\n  first: ${r.first}\n  ${r.words}`);
    const misses = answerable.filter((r) => r.rank.hybrid === null || r.rank.hybrid > 3);
    if (misses.length > 0) {
      console.log("Not in the hybrid top 3:");
      for (const m of misses) console.log(`  ${m.id} (rank ${m.rank.hybrid ?? "none"}): got ${m.top.join("; ")}`);
    }

    // 4. Distances, and what a cutoff would do.
    const relevantDistances = answerable.filter((r) => r.kind !== "keyword").map((r) => r.relevantDistance);
    const nearestUnanswerable = unanswerable.map((r) => r.nearestDistance!);
    const spread = (xs: number[]) => {
      const s = [...xs].sort((a, b) => a - b);
      return { min: s[0]?.toFixed(3), median: s[Math.floor(s.length / 2)]?.toFixed(3), max: s.at(-1)?.toFixed(3) };
    };
    console.log("\nCosine distance:");
    console.table({
      "relevant chunk, answerable": spread(relevantDistances.filter((d): d is number => d !== null)),
      "nearest chunk, unanswerable": spread(nearestUnanswerable),
    });
    const cutoffs = cutoffTable(relevantDistances, nearestUnanswerable, CUTOFFS);
    console.table(cutoffs);

    // 5. Answers, with the real chat model.
    let answers;
    if (args.answers) {
      const chatModel = createGeminiChat({ apiKey });
      const cases: (AnswerCase & { id: string; answer: string; grounding?: string; error?: string; citedSources?: unknown[] })[] = [];
      for (const [i, qn] of QUESTIONS.entries()) {
        if (i > 0) await sleep(Number(args.pause)); // stay inside free-tier requests per minute
        const conversation = await insertConversation(db, { organizationId: orgId, userId: owner.userId, workspaceId: workspace.id, title: qn.id });
        let answer = "";
        let sources: { number: number; chunkId: string }[] = [];
        let cited: number[] = [];
        let grounding: Grounding | undefined;
        let error: string | undefined;
        await answerQuestion({ db, embedder, chatModel }, viewer, conversation, qn.question, (event, data) => {
          const d = data as Record<string, unknown>;
          if (event === "sources") sources = data as typeof sources;
          if (event === "token") answer += d.text as string;
          if (event === "done") {
            cited = d.citations as number[];
            grounding = d.grounding as Grounding | undefined;
          }
          if (event === "error") error = d.code as string;
        }, new AbortController().signal);
        const citedChunks = cited.map((n) => chunkById.get(sources[n - 1]!.chunkId)!);
        const claims = grounding?.sentences.filter((s) => s.verdict !== "no_claim") ?? [];
        cases.push({
          id: qn.id,
          answerable: qn.kind !== "unanswerable",
          // "Not found" is what the person sees: a refusal, or an answer nothing supports.
          refused: grounding ? grounding.verdict === "not_found" : isRefusal(answer),
          claims: claims.length,
          supportedClaims: claims.filter((s) => s.verdict === "supported").length,
          grounding: grounding?.verdict,
          cited: cited.length,
          citedRelevant: citedChunks.filter((c) => matches(qn, c)).length,
          answer,
          // What each citation points to, so an extra one can be read and judged.
          citedSources: cited.map((n, i) => ({ n, relevant: matches(qn, citedChunks[i]!), document: citedChunks[i]!.document, text: citedChunks[i]!.content })),
          ...(error ? { error } : {}),
        });
        process.stdout.write(error ? "x" : ".");
      }
      const ok = cases.filter((c) => !c.error);
      answers = { scores: answerScores(ok), errors: cases.length - ok.length, cases };
      console.log(`\n\nAnswers (${ok.length} of ${cases.length} completed):`);
      console.table(answers.scores);
      const wrong = ok.filter((c) => c.answerable === c.refused || (c.answerable && (c.citedRelevant === 0 || c.grounding !== "grounded")));
      for (const c of wrong) console.log(`  ${c.id} (${c.grounding ?? "?"}): ${c.answer.replace(/\s+/g, " ").slice(0, 160)}`);
    }

    // 6. A second opinion on the labels (ADR-071).
    let judged;
    if (args.judge) {
      const chatModel = createGeminiChat({ apiKey });
      judged = [];
      for (const [i, qn] of QUESTIONS.filter((q) => q.kind !== "unanswerable").entries()) {
        if (i > 0) await sleep(Number(args.pause));
        const passages = rows.find((r) => r.id === qn.id)!.candidates.map((id) => chunkById.get(id)!);
        let verdicts: (boolean | null)[] | null = null;
        for (let attempt = 0; attempt < 3 && verdicts === null; attempt++) {
          verdicts = await judgePassages(chatModel, qn.question, passages).catch(() => null);
          if (verdicts === null) await sleep(15_000);
        }
        for (const [j, p] of passages.entries()) {
          const labelled = matches(qn, p);
          const judge = verdicts?.[j] ?? null;
          if (judge !== null && judge !== labelled) judged.push({ id: qn.id, question: qn.question, labelled, judge, document: p.document, content: p.content });
        }
        process.stdout.write(verdicts ? "." : "x");
      }
      console.log(`

Judge disagrees with ${judged.length} labels:`);
      for (const d of judged) console.log(`  ${d.id}: ${d.labelled ? "labelled, judge says no" : "judge says it answers"} ${d.document}: ${d.content.replace(/\s+/g, " ").slice(0, 100)}`);
    }

    if (args.json) {
      await writeFile(args.json, JSON.stringify({ model: embedder.model, chunks: chunks.length, retrieval, cutoffs, rows, answers, judged }, null, 2));
      console.log(`\nWrote ${args.json}`);
    }
  } finally {
    await fixtures.cleanup();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
