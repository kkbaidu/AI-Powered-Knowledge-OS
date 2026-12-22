import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { EmbeddingProvider } from "../ai/embeddings.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { chunkRowVectors, documentChunks, documents } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { searchByVector } from "./search.repository.js";
import { createPostgresPool } from "../infra/postgres.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createTopicEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { createMemoryRateLimiter, noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { testAuthConfig } from "../test/auth.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const embedder = createTopicEmbeddings([["refund", "money back"], ["vacation", "holiday"]]);
const appWith = (deps: { embedder?: EmbeddingProvider; rateLimiter?: typeof noopRateLimiter } = { embedder }) =>
  createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage,
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    ...deps,
  });
const app = appWith();
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

const REFUNDS = "Refunds are approved by finance within five days.";
const ERROR_CODE = "Error ERR_AUTH_401 means the access token expired.";

async function addDocument(workspace: Awaited<ReturnType<typeof createWorkspace>>, ownerId: string, text: string, type = "txt") {
  const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, ownerId, {
    name: `${crypto.randomUUID()}.${type}`,
    content: Buffer.from(text),
  });
  await processDocument({ db, storage, embedder }, doc.id);
  return doc;
}

// An organization with an open and a private workspace, and a colleague outside the private one.
async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const open = await createWorkspace(db, orgId, owner.userId, { name: "Open", visibility: "organization" });
  const hidden = await createWorkspace(db, orgId, owner.userId, { name: "Hidden", visibility: "private" });
  const colleague = await addMember(orgId, "Member");
  return { owner, orgId, open, hidden, colleague };
}

const find = (a: typeof app, token: string, orgId: string, body: object) =>
  request(a).post(`/api/v1/organizations/${orgId}/search`).set("Authorization", `Bearer ${token}`).send(body);
const texts = (res: request.Response) => res.body.data.results.map((r: { text: string }) => r.text);

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("search", () => {
  it("finds text by meaning, with no word in common, and says where it came from", async () => {
    const { owner, orgId, open } = await setup();
    const doc = await addDocument(open, owner.userId, REFUNDS);
    await addDocument(open, owner.userId, "The office opens at nine.");

    const res = await find(app, owner.token, orgId, { query: "how do I get my money back?" });

    expect(res.status).toBe(200);
    expect(res.body.data.mode).toBe("hybrid");
    expect(res.body.data.results[0]).toEqual({
      chunkId: expect.any(String),
      text: REFUNDS,
      section: null,
      page: null,
      document: { id: doc.id, name: doc.name },
      workspace: { id: open.id, name: "Open" },
      score: expect.any(Number),
      matchedBy: ["meaning"],
    });
  });

  it("finds exact codes by keyword, which embeddings miss", async () => {
    const { owner, orgId, open } = await setup();
    await addDocument(open, owner.userId, ERROR_CODE);
    await addDocument(open, owner.userId, "Tokens are signed with a secret key.");

    const res = await find(app, owner.token, orgId, { query: "ERR_AUTH_401" });

    expect(res.body.data.results[0].text).toBe(ERROR_CODE);
    expect(res.body.data.results[0].matchedBy).toContain("keywords");
    // Vector search always returns the nearest chunks, related or not (see ADR-013).
    expect(res.body.data.results[1]).toMatchObject({ matchedBy: ["meaning"] });
  });

  it("ranks a chunk found both ways first", async () => {
    const { owner, orgId, open } = await setup();
    await addDocument(open, owner.userId, "Holiday requests go to your manager.");
    await addDocument(open, owner.userId, "Refunds of a vacation booking take a week.");

    const res = await find(app, owner.token, orgId, { query: "refunds" });

    expect(res.body.data.results[0]).toMatchObject({ matchedBy: ["meaning", "keywords"] });
  });

  it("finds one row of a table among others, and returns its passage once", async () => {
    const { owner, orgId, open, hidden, colleague } = await setup();
    const table = "| Topic | Rule |\n| --- | --- |\n| Parking | Ask at the desk |\n| Refund | Within five days |\n| Vacation | 25 days |\n| Refund by card | Two weeks |";
    for (const workspace of [open, hidden]) await addDocument(workspace, owner.userId, table, "md");

    const res = await find(app, owner.token, orgId, { query: "how do I get my money back?", workspaceId: open.id });
    expect(texts(res)).toEqual([table]); // two rows match, and it is still one passage
    const rows = await db.select().from(chunkRowVectors).where(eq(chunkRowVectors.chunkId, res.body.data.results[0].chunkId));
    expect(rows).toHaveLength(3); // the first row's vector is the passage's own

    // A row is as private as the passage it leads to.
    const other = await find(app, colleague.token, orgId, { query: "how do I get my money back?" });
    expect(other.body.data.results.map((r: { workspace: { id: string } }) => r.workspace.id)).toEqual([open.id]);
  });

  it("finds a name in a long spreadsheet, where one passage's meaning covers many rows", async () => {
    const { owner, orgId, open } = await setup();
    // The question is about vacation, and so is a document; the sheet is about neither topic.
    for (let i = 0; i < 9; i++) await addDocument(open, owner.userId, `Vacation rule ${i}: ask your manager which day suits.`);
    const rows = Array.from({ length: 200 }, (_, i) => `Person ${i},${i === 150 ? "Adwoa" : "Someone"},Desk ${i},Remote on day ${i % 5}`);
    await addDocument(open, owner.userId, ["Number,First name,Place,Days", ...rows].join("\n"), "csv");

    const res = await find(app, owner.token, orgId, { query: "Which day is Adwoa's vacation?" });
    const named = res.body.data.results.find((r: { text: string }) => r.text.includes("Adwoa"));
    expect(named?.matchedBy).toContain("keywords");
  });

  it("beside meaning, counts only passages with every word, or a code from the question", async () => {
    const { owner, orgId, open } = await setup();
    await addDocument(open, owner.userId, ERROR_CODE);
    await addDocument(open, owner.userId, "The app was closed all morning yesterday.");
    for (const day of ["Monday", "Tuesday"]) await addDocument(open, owner.userId, `The app was closed all morning on ${day}.`);
    const found = async (query: string) =>
      Object.fromEntries((await find(app, owner.token, orgId, { query })).body.data.results.map((r: { text: string; matchedBy: string[] }) => [r.text, r.matchedBy]));

    expect(await found("the app said ERR_AUTH_401 all morning, how do I fix it?")).toMatchObject({
      [ERROR_CODE]: ["meaning", "keywords"],
      "The app was closed all morning yesterday.": ["meaning"],
    });
    expect((await found("app closed yesterday"))["The app was closed all morning yesterday."]).toEqual(["meaning", "keywords"]);
  });

  it("never returns what the caller may not see", async () => {
    const { owner, orgId, open, hidden, colleague } = await setup();
    await addDocument(open, owner.userId, "Refunds: public policy.");
    await addDocument(hidden, owner.userId, "Refunds: secret settlement.");
    const outsider = await setup(); // another organization, with its own refund document
    await addDocument(outsider.open, outsider.owner.userId, "Refunds: someone else's.");

    const query = { query: "refunds", limit: 50 };
    expect(texts(await find(app, colleague.token, orgId, query))).toEqual(["Refunds: public policy."]);
    expect(texts(await find(app, owner.token, orgId, query)).sort()).toEqual([
      "Refunds: public policy.",
      "Refunds: secret settlement.",
    ]);
    // Naming the private workspace does not help.
    expect(texts(await find(app, colleague.token, orgId, { ...query, workspaceId: hidden.id }))).toEqual([]);
    expect(texts(await find(app, owner.token, orgId, { ...query, workspaceId: open.id }))).toEqual([
      "Refunds: public policy.",
    ]);
    expect((await find(app, outsider.owner.token, orgId, query)).status).toBe(404);
  });

  it("skips documents that are not ready, or were embedded by another model", async () => {
    const { owner, orgId, open } = await setup();
    const pending = await addDocument(open, owner.userId, "Refunds: being reprocessed.");
    const oldModel = await addDocument(open, owner.userId, "Refunds: old model.");
    await db.update(documents).set({ status: "processing" }).where(eq(documents.id, pending.id));
    await db.update(documents).set({ embeddingModel: "old" }).where(eq(documents.id, oldModel.id));

    const res = await find(app, owner.token, orgId, { query: "money back" });

    expect(texts(res)).toEqual([]);
  });

  it("falls back to keywords when embedding the question fails, or there is no model", async () => {
    const { owner, orgId, open } = await setup();
    await addDocument(open, owner.userId, REFUNDS);
    const down = { ...embedder, embedQuery: () => Promise.reject(new Error("gemini down")) };

    for (const a of [appWith({ embedder: down }), appWith({})]) {
      const res = await find(a, owner.token, orgId, { query: "refunds" });
      expect(res.status).toBe(200);
      expect(res.body.data.mode).toBe("keyword");
      expect(texts(res)).toEqual([REFUNDS]);
    }
  });

  it("beside meaning, ignores a rare lowercase word, but not a rare capitalized one", async () => {
    const { owner, orgId, open } = await setup();
    await addDocument(open, owner.userId, REFUNDS);
    const colleagues = "Colleagues meet in the kitchen on Fridays."; // the only passage with "colleagues"
    await addDocument(open, owner.userId, colleagues);
    const found = async (query: string) => (await find(app, owner.token, orgId, { query })).body.data.results as { text: string; matchedBy: string[] }[];

    // The question is about refunds; "colleagues" only says whose.
    const asked = await found("how do colleagues get their money back?");
    expect(asked[0]!.text).toBe(REFUNDS);
    expect(asked.find((r) => r.text === colleagues)?.matchedBy ?? []).not.toContain("keywords");
    // Written as a name, the same rare word still counts.
    expect((await found("how does Kitchen get their money back?")).find((r) => r.text === colleagues)?.matchedBy).toContain("keywords");
  });

  it("ranks the passage with a full name above one that merely shares a rare ordinary word", async () => {
    const { owner, orgId, open } = await setup();
    // Each name is in every passage of the directory; only one passage has the two together.
    const named: Record<number, string> = { 5: "Akosua Mensah", 10: "Kofi Ofori", 40: "Akosua Ofori", 60: "Akosua Boateng", 65: "Yaw Ofori" };
    const rows = Array.from({ length: 81 }, (_, i) => `| ${named[i] ?? `Person ${i}`} | Paralegal | Accra, 3rd floor | ${2100 + i} |`);
    const directory = await addDocument(open, owner.userId, ["| Name | Role | Office | Extension |", "|---|---|---|---|", ...rows].join("\n"), "md");
    const parcels = "Leave parcels at the front desk."; // "desk" is in no other passage
    await addDocument(open, owner.userId, parcels);
    const passages = await db.select().from(documentChunks).where(eq(documentChunks.documentId, directory.id));
    expect(passages.filter((p) => p.content.includes("Akosua") && p.content.includes("Ofori"))).toHaveLength(3);

    const res = await find(appWith({}), owner.token, orgId, { query: "What is Akosua Ofori's desk extension?" });
    expect(res.body.data.mode).toBe("keyword");
    expect(texts(res)[0]).toContain("| Akosua Ofori |");
    expect(texts(res)).toContain(parcels); // still found, just not first
  });

  it("falls back to keywords that find a question typed as a sentence, most matching words first", async () => {
    const { owner, orgId, open } = await setup();
    const plan = "Pilot owner: Ama Owusu. The go / no-go review is on 27 March.";
    const partial = "The pilot starts on 9 March.";
    await addDocument(open, owner.userId, plan);
    await addDocument(open, owner.userId, partial);
    await addDocument(open, owner.userId, "Holiday requests go to your manager.");
    const down = appWith({ embedder: { ...embedder, embedQuery: () => Promise.reject(new Error("gemini down")) } });

    // Every word required, "who", "the" and "is" included, found nothing here before (ADR-056).
    const res = await find(down, owner.token, orgId, { query: "Who is the pilot owner, and when is the no-go review?" });
    expect(res.body.data.mode).toBe("keyword");
    expect(texts(res).slice(0, 2)).toEqual([plan, partial]);
  });

  it("keeps a query written with search syntax strict", async () => {
    const { owner, orgId, open } = await setup();
    await addDocument(open, owner.userId, "Refunds of a vacation booking take a week.");
    await addDocument(open, owner.userId, "Refund window: 30 days.");
    const keywordsOnly = appWith({});

    expect(texts(await find(keywordsOnly, owner.token, orgId, { query: "refunds -vacation" }))).toEqual([]);
    expect(texts(await find(keywordsOnly, owner.token, orgId, { query: '"refund window"' }))).toEqual(["Refund window: 30 days."]);
  });

  it("accepts any typed text, and refuses an empty or huge query", async () => {
    const { owner, orgId } = await setup();
    for (const query of ['"unclosed', "a & | ! :* ( )", "-", "'; drop table users; --"]) {
      expect((await find(app, owner.token, orgId, { query })).status, query).toBe(200);
    }
    expect((await find(app, owner.token, orgId, { query: "  " })).status).toBe(422);
    expect((await find(app, owner.token, orgId, { query: "x".repeat(501) })).status).toBe(422);
    expect((await find(app, owner.token, orgId, { query: "x", limit: 51 })).status).toBe(422);
  });

  it("limits how often one person can search", async () => {
    const { owner, orgId } = await setup();
    const limited = appWith({ embedder, rateLimiter: createMemoryRateLimiter() });
    for (let i = 0; i < 30; i++) await find(limited, owner.token, orgId, { query: "x" });
    const res = await find(limited, owner.token, orgId, { query: "x" });
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBeDefined();
  });
});

describe("the vector index with a visibility filter", () => {
  // Retried: an HNSW index is approximate, so even a correct query can miss now and then,
  // depending on how the graph was built (random levels per insert). This failed about one
  // CI run in four (x86) and never in 300+ local runs (arm64, pgvector 0.8.7 and 1.0.0).
  // Each attempt inserts fresh noise and builds a new graph. A real regression, such as
  // iterative scans switched off, fails every attempt, so it is still caught.
  it("still finds the caller's chunk when many other tenants' chunks are nearer", { retry: 2 }, async () => {
    const mine = await setup();
    const doc = await addDocument(mine.open, mine.owner.userId, "Refunds take a week.");
    const noise = await setup();
    const noiseDoc = await addDocument(noise.open, noise.owner.userId, "noise");
    // Axis 0 is "refunds". The noise points almost exactly that way; ours less so.
    const axis = (weights: Record<number, string>) =>
      sql.raw(`('[' || array_to_string(array(select case ${Object.entries(weights).map(([i, w]) => `when i = ${Number(i) + 1} then ${w}`).join(" ")} else 0 end from generate_series(1, 768) i), ',') || ']')::vector`);

    await db.execute(sql`update document_chunks set embedding = ${axis({ 0: "0.2", 2: "1" })} where document_id = ${doc.id}`);
    await db.execute(sql`
      insert into document_chunks (document_id, workspace_id, organization_id, position, content, embedding)
      select ${noiseDoc.id}, ${noise.open.id}, ${noise.orgId}, g, 'noise', ${axis({ 0: "1", 1: "0.001 * g" })}
      from generate_series(1, 200) g`);

    let found: unknown[];
    try {
      found = await db.transaction(async (tx) => {
        // With little data the planner searches the workspace exactly. Forbid sorting so it
        // must use the vector index, as it would for a large workspace. Without iterative
        // scans, the index returns the 40 nearest chunks (all noise), the filter removes
        // them and nothing is left. 200 noise chunks, not thousands: an iterative scan is
        // still approximate and gives up at a memory limit, so how far it gets past a very
        // large crowd depends on how the index graph happened to be built. With 2,000 this
        // test failed about one CI run in three.
        await tx.execute(sql`set local enable_sort = off`);
        const viewer = { organizationId: mine.orgId, userId: mine.owner.userId, permissions: new Set<string>() };
        const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
        return searchByVector(tx, { viewer }, vector, embedder.model);
      });
    } finally {
      // Deleted rows stay in the index until a vacuum, and an iterative scan gives up after
      // hnsw.max_scan_tuples (20,000) entries. Leftovers from earlier runs would use that up.
      await db.execute(sql`delete from document_chunks where document_id = ${noiseDoc.id}`);
      await db.execute(sql`vacuum document_chunks`);
    }

    expect(found).toHaveLength(1);
  });
});
