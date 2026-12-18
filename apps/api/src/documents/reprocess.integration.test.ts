import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, isNull } from "drizzle-orm";
import request from "supertest";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { citationsFor, saveAnswer } from "../chat/chat.repository.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { auditEvents, conversations, documentChunks, documents, workspaces } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { deleteReplacedChunks } from "../ingestion/ingestion.repository.js";
import { MAX_ATTEMPTS, processDocument } from "../ingestion/processDocument.js";
import { readerVersion } from "../ingestion/readerVersion.js";
import { sweepUnfinished } from "../ingestion/sweep.js";
import { testAuthConfig } from "../test/auth.js";
import { createFakeEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { uploadDocument } from "./documents.service.js";
import { openSource } from "./sources.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const embedder = createFakeEmbeddings();
const queued: string[] = [];
const documentQueue = { add: async (id: string) => void queued.push(id) };
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ auth: testAuthConfig, pgPool: pool, redis, storage, documentQueue, rateLimiter: noopRateLimiter, embedder });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

const DAY = 24 * 60 * 60_000;
const TEXT = "# Limits\n\nThese limits apply to everyone.\n\n| Topic | Limit |\n| --- | --- |\n| Passwords | 5 tries |\n| Guests | 2 a day |";
// How the first version read it: headings, text and table in one passage.
const OLD = "Limits\n\nThese limits apply to everyone.\n\n| Topic | Limit |\n| --- | --- |\n| Passwords | 5 tries |\n| Guests | 2 a day |";

const load = async (id: string) => (await db.select().from(documents).where(eq(documents.id, id)))[0]!;
const current = (id: string) =>
  db.select().from(documentChunks).where(and(eq(documentChunks.documentId, id), isNull(documentChunks.replacedAt))).orderBy(asc(documentChunks.position));
const work = (id: string, deps = {}) => processDocument({ db, storage, embedder, ...deps }, id);

// A document as the first version of the reading code left it.
async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Rules", visibility: "organization" });
  const doc = await uploadDocument({ db, storage, documentQueue }, workspace, owner.userId, { name: "rules.md", content: Buffer.from(TEXT) });
  await work(doc.id);
  const [first, ...rest] = await current(doc.id);
  for (const chunk of rest) await db.delete(documentChunks).where(eq(documentChunks.id, chunk.id));
  await db.update(documentChunks).set({ content: OLD }).where(eq(documentChunks.id, first!.id));
  await db.update(documents).set({ readerVersion: 1 }).where(eq(documents.id, doc.id));
  const path = `/api/v1/organizations/${orgId}/workspaces/${workspace.id}/documents`;
  const post = (to: string, token = owner.token) => request(app).post(`${path}${to}`).set("Authorization", `Bearer ${token}`);
  const list = async () => (await request(app).get(path).set("Authorization", `Bearer ${owner.token}`)).body.data.documents;
  const viewer = { organizationId: orgId, userId: owner.userId, permissions: new Set<string>() };
  // An answer that cites the passage.
  const cite = async (chunkId: string) => {
    const [conversation] = await db.insert(conversations).values({ organizationId: orgId, userId: owner.userId, title: "Limits" }).returning();
    return saveAnswer(db, { conversationId: conversation!.id, role: "assistant", content: "5 tries [1]." }, [{ number: 1, chunkId }]);
  };
  queued.length = 0;
  return { owner, orgId, workspace, doc, old: first!, post, list, viewer, cite };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("reading documents again", () => {
  it("replaces the passages, and old answers keep the ones they cite", async () => {
    const { owner, orgId, doc, old, post, list, viewer, cite } = await setup();
    const answer = await cite(old.id);
    expect((await list())[0]).toMatchObject({ outdated: true, rereading: false });

    const res = await post("/reprocess");
    expect([res.status, res.body.data.count]).toEqual([202, 1]);
    expect(queued).toEqual([doc.id]);
    expect((await list())[0]).toMatchObject({ status: "ready", rereading: true });
    expect(await current(doc.id)).toHaveLength(1); // still found as it was, until the new reading is done

    await work(doc.id);

    expect((await list())[0]).toMatchObject({ status: "ready", outdated: false, rereading: false, rereadFailed: false });
    expect((await load(doc.id)).readerVersion).toBe(readerVersion("text/markdown"));
    const passages = await current(doc.id);
    expect(passages.map((p) => p.position)).toEqual([0, 1]);
    expect(passages.map((p) => p.id)).not.toContain(old.id);

    // Search finds the new passages only.
    const found = await request(app).post(`/api/v1/organizations/${orgId}/search`).set("Authorization", `Bearer ${owner.token}`).send({ query: "passwords" });
    const ids = found.body.data.results.map((r: { chunkId: string }) => r.chunkId);
    expect(ids).toContain(passages[1]!.id);
    expect(ids).not.toContain(old.id);

    // The answer shows the text it was written from, and opens the document at that place.
    expect(await citationsFor(db, viewer, [answer.id])).toMatchObject([{ chunkId: old.id, text: OLD }]);
    const opened = await openSource(db, viewer, old.id);
    expect(opened.passages.map((p) => p.id)).toEqual(passages.map((p) => p.id));
    expect(opened.citedIds).toEqual(passages.map((p) => p.id)); // its text is in both now
  });

  it("keeps the passages it has when the new reading fails, and can be asked again", async () => {
    const { doc, old, post, list } = await setup();
    await post("/reprocess");
    const broken = { extract: async () => Promise.reject(new Error("storage is down")) };
    for (let i = 1; i < MAX_ATTEMPTS; i++) await expect(work(doc.id, broken)).rejects.toThrow("storage is down");
    await work(doc.id, broken); // the last attempt gives up

    expect((await current(doc.id)).map((c) => c.id)).toEqual([old.id]);
    expect((await list())[0]).toMatchObject({ status: "ready", outdated: true, rereading: false, rereadFailed: true });

    expect((await post("/reprocess")).body.data.count).toBe(1);
    await work(doc.id);
    expect((await list())[0]).toMatchObject({ outdated: false, rereadFailed: false });
  });

  it("saves only the latest attempt's reading", async () => {
    const { doc, post } = await setup();
    await post("/reprocess");
    let release = () => {};
    const stalled = new Promise<void>((resolve) => (release = resolve));
    const slow = { ...embedder, embedDocuments: async (items: Parameters<typeof embedder.embedDocuments>[0]) => (await stalled, embedder.embedDocuments(items)) };
    const first = work(doc.id, { embedder: slow });
    await expect.poll(async () => (await load(doc.id)).reprocessAttempts).toBe(1);

    await work(doc.id); // another worker took over
    const saved = (await current(doc.id)).map((c) => c.id);
    release();
    await first;

    expect((await current(doc.id)).map((c) => c.id)).toEqual(saved);
  });

  it("deletes replaced passages after two days, unless something cites them", async () => {
    const { doc, old, post, cite } = await setup();
    const { documentId, workspaceId, organizationId, embedding } = old;
    await db.insert(documentChunks).values({ documentId, workspaceId, organizationId, embedding, position: 1, content: "Never cited." });
    const [, uncited] = await current(doc.id);
    const answer = await cite(old.id);
    await post("/reprocess");
    await work(doc.id);
    const left = async () => (await db.select({ id: documentChunks.id }).from(documentChunks).where(eq(documentChunks.documentId, doc.id))).map((c) => c.id);

    await deleteReplacedChunks(db, Date.now() + DAY); // an answer being written may still cite it
    expect(await left()).toContain(uncited!.id);
    await deleteReplacedChunks(db, Date.now() + 3 * DAY);
    expect(await left()).not.toContain(uncited!.id);
    expect(await left()).toContain(old.id);
    expect(await left()).toHaveLength(3); // with the two current ones

    await db.delete(conversations).where(eq(conversations.id, answer.conversationId));
    await deleteReplacedChunks(db, Date.now() + 3 * DAY);
    expect(await left()).not.toContain(old.id);
  });

  it("starts a failed document over, and refuses one that is up to date", async () => {
    const { doc, post, list } = await setup();
    await db.delete(documentChunks).where(eq(documentChunks.documentId, doc.id));
    await db.update(documents).set({ status: "failed", failureReason: "processing_error", processingAttempts: MAX_ATTEMPTS }).where(eq(documents.id, doc.id));

    const res = await post(`/${doc.id}/reprocess`);
    expect(res.status).toBe(202);
    expect(res.body.data.document).toMatchObject({ status: "uploaded", failureReason: null });
    await work(doc.id);
    expect((await list())[0]).toMatchObject({ status: "ready", outdated: false });

    const again = await post(`/${doc.id}/reprocess`);
    expect(again.body.error.code).toBe("DOCUMENT_UP_TO_DATE");
    expect((await post(`/${crypto.randomUUID()}/reprocess`)).status).toBe(404);
  });

  it("is for people who may add documents, asks once, is recorded, and survives a lost queue", async () => {
    const { owner, orgId, workspace, doc, post } = await setup();
    const reader = await addMember(orgId, "Viewer");
    expect((await post("/reprocess", reader.token)).status).toBe(403);
    expect((await post(`/${doc.id}/reprocess`, reader.token)).status).toBe(403);

    expect((await post("/reprocess")).body.data.count).toBe(1);
    expect((await post("/reprocess")).body.data.count).toBe(0);
    const events = await db.select().from(auditEvents).where(and(eq(auditEvents.organizationId, orgId), eq(auditEvents.action, "document.reprocessed")));
    expect(events).toMatchObject([{ actorUserId: owner.userId, metadata: { count: 1, workspace: "Rules" } }]);

    const swept: string[] = [];
    await sweepUnfinished(db, { add: async (id) => void swept.push(id) }, Date.now() + DAY);
    expect(swept).toContain(doc.id);

    await db.update(workspaces).set({ archivedAt: new Date() }).where(eq(workspaces.id, workspace.id));
    expect((await post("/reprocess")).body.error.code).toBe("WORKSPACE_ARCHIVED");
  });
});
