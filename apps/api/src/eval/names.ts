// Measures whether a question that names one person, or one code, finds that row of a long
// table (ADR-068). The table is a staff directory whose rows look alike: first and last names
// repeat across rows, so only the full name tells them apart. It sits among the repository's
// own docs, as in the main evaluation. Needs the database and GEMINI_API_KEY (vectors cached).
//
//   pnpm --filter @atlas/api eval:names
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createGeminiEmbeddings } from "../ai/gemini.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { DEFAULT_ROLES } from "../db/seed-data.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { createPostgresPool } from "../infra/postgres.js";
import { processDocument } from "../ingestion/processDocument.js";
import { logger } from "../logger.js";
import { searchByKeywords, searchByVector, type SearchScope } from "../search/search.repository.js";
import { search } from "../search/search.service.js";
import { keywordTerms } from "../search/keywords.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { cacheEmbeddings } from "./cachedEmbeddings.js";
import { firstRelevantRank } from "./metrics.js";
import { EXCLUDED } from "./questions.js";

const TOP_K = 8;
const VERBOSE = process.argv.includes("--verbose");
const SMALL = ["011-document-processing.md", "036-email-outbox.md", "043-google-drive.md", "061-spreadsheets-as-sources.md"];
const REPO = new URL("../../../../", import.meta.url);
const CACHE = fileURLToPath(new URL("../../.eval-cache/embeddings.jsonl", import.meta.url));

// The same directory every time.
let state = 11n;
const random = (below: number) => {
  state = (state * 1103515245n + 12345n) % 2147483648n;
  return Number(state >> 8n) % below;
};
const FIRST = ["Kwame", "Abena", "Kofi", "Ama", "Yaw", "Akosua", "Kwabena", "Efua", "Kojo", "Adwoa", "Kwesi", "Afia"];
const LAST = ["Mensah", "Owusu", "Boateng", "Asante", "Osei", "Agyeman", "Darko", "Appiah", "Ofori", "Antwi"];
const OFFICES = ["Accra, 3rd floor", "Accra, 4th floor", "Kumasi office", "Takoradi office", "Tema, ground floor"];
const ROLES = ["Paralegal", "Associate", "Senior associate", "Legal assistant", "Compliance officer", "Contracts manager"];
const people: { name: string; role: string; office: string; ext: string; laptop: string }[] = [];
while (people.length < 60) {
  const name = `${FIRST[random(12)]} ${LAST[random(10)]}`;
  if (people.some((p) => p.name === name)) continue;
  people.push({ name, role: ROLES[random(6)]!, office: OFFICES[random(5)]!, ext: String(2100 + people.length * 3), laptop: `LAP-${4000 + random(6000)}` });
}
const DIRECTORY = [
  "# Staff directory",
  "",
  "Every member of the legal team, with their desk extension, office and the laptop issued to them.",
  "",
  "| Name | Role | Office | Extension | Laptop tag |",
  "|---|---|---|---|---|",
  ...people.map((p) => `| ${p.name} | ${p.role} | ${p.office} | ${p.ext} | ${p.laptop} |`),
].join("\n");

// Written as people ask: the name or code in the middle of a longer question.
const ASK: ((p: (typeof people)[number]) => [string, string])[] = [
  (p) => [`I need to call ${p.name} about the lease renewal before Friday, what is their desk extension?`, p.name],
  (p) => [`Which office does ${p.name} work from, so I know where to send the signed contracts?`, p.name],
  (p) => [`Who has the laptop tagged ${p.laptop}? IT found it in the meeting room.`, p.laptop],
  (p) => [`Can you tell me what role ${p.name} has on the team and how to reach them by phone?`, p.name],
  (p) => [`A client asked for ${p.name}; is that person in Accra or somewhere else?`, p.name],
  (p) => [`Our asset audit lists ${p.laptop} as missing a user, who was it issued to?`, p.laptop],
  (p) => [`Before the hearing tomorrow I want to check with ${p.name}: where do they sit and what is their extension?`, p.name],
  (p) => [`Is ${p.name} a paralegal or an associate, and which floor are they on?`, p.name],
  (p) => [`Somebody left laptop ${p.laptop} at reception, whose is it and where should it go?`, p.laptop],
  (p) => [`whats ${p.name.toLowerCase()}'s extension`, p.name],
  (p) => [`${p.name}`, p.name],
  (p) => [`Could you remind me of ${p.name.split(" ")[0]}'s extension? ${p.name}, I mean.`, p.name],
];
const QUESTIONS = Array.from({ length: 24 }, (_, i) => ASK[i % ASK.length]!(people[(i * 7 + 3) % people.length]!));

async function main() {
  const apiKey = config.gemini.apiKey;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set: the evaluation needs real embeddings");
  logger.level = "warn";
  const pool = createPostgresPool(config.postgres);
  const db = createDb(pool);
  const fixtures = tenantFixtures(db);
  try {
    await seedPermissions(db);
    const embedder = await cacheEmbeddings(createGeminiEmbeddings({ apiKey, retryDelaysMs: [15_000, 30_000, 60_000] }), CACHE);
    const { owner, orgId } = await fixtures.orgOwnedByNewUser("Atlas names evaluation");
    const viewer = { organizationId: orgId, userId: owner.userId, permissions: new Set<string>(DEFAULT_ROLES.Owner) };
    const storage = createMemoryStorage();
    const adrs = (await readdir(new URL("docs/adr/", REPO))).filter((f) => f.endsWith(".md") && !EXCLUDED.has(f)).sort();
    // A team's few documents and a large library behave differently: in a few, an ordinary
    // word is in only one or two passages and looks as telling as a name.
    for (const [label, docs] of [["Small workspace (directory and 4 docs)", SMALL], ["Large workspace (directory and every ADR)", adrs]] as const) {
      const workspace = await createWorkspace(db, orgId, owner.userId, { name: label.split(" (")[0]!, visibility: "organization" });
      const files: [string, Buffer][] = [["staff-directory.md", Buffer.from(DIRECTORY)]];
      for (const f of docs) files.push([f, await readFile(new URL(`docs/adr/${f}`, REPO))]);
      for (const [name, content] of files) {
        const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, owner.userId, { name, content });
        await processDocument({ db, storage, embedder }, doc.id);
      }
      console.log(`\n${label}`);
      await measure({ viewer, workspaceId: workspace.id });
    }
    console.log(`Embedded now: ${embedder.misses()}.`);

    async function measure(scope: SearchScope) {
    let hybrid1 = 0, hybrid3 = 0, hybrid8 = 0, meaning1 = 0;
    for (const [question, want] of QUESTIONS) {
      const relevant = (text: string) => text.includes(`| ${want} |`);
      const hybrid = (await search({ db, embedder }, scope, { query: question, limit: TOP_K })).results;
      const vector = await embedder.embedQuery(question);
      const [byMeaning, byWords] = await db.transaction((tx) =>
        Promise.all([searchByVector(tx, scope, vector, embedder.model), searchByKeywords(tx, scope, question)]),
      );
      const rank = firstRelevantRank(hybrid, (r) => relevant(r.text));
      const meaning = firstRelevantRank(byMeaning.slice(0, TOP_K), (r) => relevant(r.content));
      if (rank === 1) hybrid1++;
      if (rank !== null && rank <= 3) hybrid3++;
      if (rank !== null) hybrid8++;
      if (meaning === 1) meaning1++;
      const above = rank === 1 ? "" : `  above it: ${hybrid.slice(0, 2).map((r) => `${r.document.name} (${r.matchedBy.join("+")})`).join(", ")}`;
      const exact = byWords.filter((h) => h.exact).slice(0, 3).map((h) => h.documentName.slice(0, 18)).join(", ");
      // For a miss: each word of the question, how many passages here have it, and whether
      // the passage ranked first does.
      let words = "";
      if (rank !== 1 && hybrid[0]) {
        const rows = await Promise.all((keywordTerms(question) ?? []).map(async (term) => {
          const { rows: [r] } = await pool.query<{ n: string; top: boolean }>(
            `select count(*) n, bool_or(id = $3) top from document_chunks where workspace_id = $1 and search_vector @@ plainto_tsquery('simple', $2)`,
            [scope.workspaceId, term, hybrid[0]!.chunkId],
          );
          return `${term}:${r!.n}${r!.top ? "*" : ""}`;
        }));
        words = `\n      words (passages here, * in the first result): ${rows.join(" ")}`;
      }
      if (VERBOSE || rank !== 1) console.log(`hybrid ${rank ?? "-"}  meaning ${meaning ?? "-"}  exact words: ${exact || "none"}  | ${question.slice(0, 72)}${above}${words}`);
    }
    console.log(`${QUESTIONS.length} questions, ${people.length} people. Right row's passage first: ${hybrid1}, top 3: ${hybrid3}, top 8: ${hybrid8}. By meaning alone, first: ${meaning1}.`);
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
