import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { ChatModel } from "../ai/chat.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { answerFeedback, messages } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { createFakeChat } from "../test/chatModel.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createTopicEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const embedder = createTopicEmbeddings([["refund", "money back"], ["holiday"]]);
const appWith = (chatModel: ChatModel) =>
  createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage,
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    embedder,
    chatModel,
  });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const open = await createWorkspace(db, orgId, owner.userId, { name: "Policies", visibility: "organization" });
  const empty = await createWorkspace(db, orgId, owner.userId, { name: "Empty", visibility: "organization" });
  const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, open, owner.userId, {
    name: "refunds.txt",
    content: Buffer.from("Refunds are approved by finance within five days."),
  });
  await processDocument({ db, storage, embedder }, doc.id);
  const app = appWith(createFakeChat(["Refunds take five days [1]."]));
  const base = `/api/v1/organizations/${orgId}/conversations`;
  return { owner, orgId, open, empty, doc, app, base };
}

// Asks one question in a new conversation and returns the answer's id.
async function answer(app: ReturnType<typeof appWith>, token: string, base: string, question: string, body = {}) {
  const created = await request(app).post(base).set(as(token)).send(body);
  const id = created.body.data.conversation.id as string;
  const res = await request(app).post(`${base}/${id}/messages`).set(as(token)).send({ content: question });
  const done = res.text.split("\n\n").find((b) => b.startsWith("event: done"))!;
  const messageId = JSON.parse(done.split("\n")[1]!.slice(6)).messageId as string;
  return { conversation: `${base}/${id}`, messageId };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("rating an answer", () => {
  it("keeps one rating per answer: a thumbs up, replaced by a flag with a reason, then taken back", async () => {
    const { owner, app, base } = await setup();
    const { conversation, messageId } = await answer(app, owner.token, base, "How do I get my money back?");
    const url = `${conversation}/messages/${messageId}/feedback`;

    const up = await request(app).put(url).set(as(owner.token)).send({ rating: "up" });
    expect(up.status).toBe(200);
    expect(up.body.data.feedback).toEqual({ rating: "up", reason: null, comment: null });

    const down = await request(app).put(url).set(as(owner.token)).send({ rating: "down", reason: "outdated", comment: "  It's ten days now. " });
    expect(down.body.data.feedback).toEqual({ rating: "down", reason: "outdated", comment: "It's ten days now." });
    expect(await db.select().from(answerFeedback).where(eq(answerFeedback.messageId, messageId))).toHaveLength(1);

    const { body } = await request(app).get(conversation).set(as(owner.token));
    expect(body.data.messages.map((m: { feedback: unknown }) => m.feedback)).toEqual([
      null,
      { rating: "down", reason: "outdated", comment: "It's ten days now." },
    ]);

    expect((await request(app).delete(url).set(as(owner.token))).status).toBe(204);
    const after = await request(app).get(conversation).set(as(owner.token));
    expect(after.body.data.messages[1].feedback).toBeNull();
  });

  it("accepts a flag with no reason, and refuses a reason on a thumbs up", async () => {
    const { owner, app, base } = await setup();
    const { conversation, messageId } = await answer(app, owner.token, base, "refunds?");
    const url = `${conversation}/messages/${messageId}/feedback`;

    expect((await request(app).put(url).set(as(owner.token)).send({ rating: "down" })).body.data.feedback).toEqual({
      rating: "down",
      reason: null,
      comment: null,
    });
    expect((await request(app).put(url).set(as(owner.token)).send({ rating: "up", reason: "wrong" })).status).toBe(422);
    expect((await request(app).put(url).set(as(owner.token)).send({ rating: "down", reason: "rude" })).status).toBe(422);
    // The database holds the same line, whatever writes to it.
    await request(app).put(url).set(as(owner.token)).send({ rating: "down", reason: "wrong" });
    await expect(db.update(answerFeedback).set({ rating: "up" }).where(eq(answerFeedback.messageId, messageId))).rejects.toThrow();
  });

  it("rates only finished answers in the person's own conversations", async () => {
    const { owner, orgId, app, base } = await setup();
    const { conversation, messageId } = await answer(app, owner.token, base, "refunds?");
    const colleague = await addMember(orgId, "Member");
    const rate = (token: string, url: string) => request(app).put(url).set(as(token)).send({ rating: "up" });

    // Someone else's conversation does not exist for them.
    expect((await rate(colleague.token, `${conversation}/messages/${messageId}/feedback`)).status).toBe(404);
    // The question is not an answer.
    const own = await request(app).get(conversation).set(as(owner.token));
    const questionId = own.body.data.messages[0].id as string;
    expect((await rate(owner.token, `${conversation}/messages/${questionId}/feedback`)).body.error.code).toBe("ANSWER_NOT_FOUND");
    // An answer that never finished has nothing to judge.
    await db.update(messages).set({ status: "interrupted" }).where(eq(messages.id, messageId));
    expect((await rate(owner.token, `${conversation}/messages/${messageId}/feedback`)).status).toBe(404);
    expect((await rate(owner.token, `${conversation}/messages/not-a-uuid/feedback`)).status).toBe(404);
  });
});

describe("the quality report", () => {
  it("is for people with quality.read: Owners and Admins", async () => {
    const { orgId, app, owner } = await setup();
    const member = await addMember(orgId, "Member");
    const admin = await addMember(orgId, "Admin");
    const url = `/api/v1/organizations/${orgId}/quality`;
    expect((await request(app).get(url).set(as(member.token))).status).toBe(403);
    expect((await request(app).get(url).set(as(admin.token))).status).toBe(200);
    expect((await request(app).get(url).set(as(owner.token))).status).toBe(200);
    expect((await request(app).get(`${url}?days=12`).set(as(owner.token))).status).toBe(422);
  });

  it("counts answers and ratings, lists flagged answers with their question and documents, and groups unanswered questions", async () => {
    const { owner, orgId, empty, doc, app, base } = await setup();
    const member = await addMember(orgId, "Member");

    const flagged = await answer(app, member.token, base, "How do I get my money back?");
    await request(app)
      .put(`${flagged.conversation}/messages/${flagged.messageId}/feedback`)
      .set(as(member.token))
      .send({ rating: "down", reason: "wrong", comment: "Finance takes ten days." });
    const liked = await answer(app, owner.token, base, "refunds?");
    await request(app).put(`${liked.conversation}/messages/${liked.messageId}/feedback`).set(as(owner.token)).send({ rating: "up" });
    // Nothing in the Empty workspace, so these are "not found", without the model.
    await answer(app, member.token, base, "What is the parental leave policy?", { workspaceId: empty.id });
    await answer(app, owner.token, base, "what is the parental leave policy", { workspaceId: empty.id });
    await answer(app, owner.token, base, "Who approves travel?", { workspaceId: empty.id });
    // Another organization's answers never show.
    const other = await setup();
    await answer(other.app, other.owner.token, other.base, "Elsewhere?", { workspaceId: other.empty.id });

    const { body } = await request(app).get(`/api/v1/organizations/${orgId}/quality`).set(as(owner.token));

    expect(body.data.days).toBe(30);
    expect(body.data.summary).toEqual({ answers: 5, helpful: 1, flagged: 1, notFound: 3 });
    expect(body.data.flagged).toEqual([
      expect.objectContaining({
        messageId: flagged.messageId,
        question: "How do I get my money back?",
        answer: "Refunds take five days [1].",
        verdict: "grounded",
        reason: "wrong",
        comment: "Finance takes ten days.",
        documents: [{ id: doc.id, name: "refunds.txt" }],
      }),
    ]);
    expect(body.data.unanswered).toMatchObject([
      { question: "what is the parental leave policy", count: 2, searched: [{ id: empty.id, name: "Empty" }] },
      { question: "Who approves travel?", count: 1 },
    ]);
    // Nobody is named: not who asked, not who flagged.
    expect(JSON.stringify(body.data)).not.toContain(member.userId);
    expect(JSON.stringify(body.data)).not.toContain(member.email);
  });

  it("forgets a flag when its conversation is deleted", async () => {
    const { owner, orgId, app, base } = await setup();
    const { conversation, messageId } = await answer(app, owner.token, base, "refunds?");
    await request(app).put(`${conversation}/messages/${messageId}/feedback`).set(as(owner.token)).send({ rating: "down" });
    await request(app).delete(conversation).set(as(owner.token));

    const { body } = await request(app).get(`/api/v1/organizations/${orgId}/quality`).set(as(owner.token));
    expect(body.data.summary).toEqual({ answers: 0, helpful: 0, flagged: 0, notFound: 0 });
    expect(body.data.flagged).toEqual([]);
  });
});
