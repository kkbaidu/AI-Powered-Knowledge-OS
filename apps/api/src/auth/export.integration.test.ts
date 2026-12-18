import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { EMBEDDING_DIMENSIONS } from "../ai/embeddings.js";
import { answerFeedback, auditEvents, citations, conversations, documentChunks, messages, users } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { hashPassword } from "./passwords.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const exportFor = (token: string) => request(app).get("/api/v1/auth/me/export").set(as(token));

// A member with a password, one conversation (a question, a rated answer citing two sources,
// one of whose documents is gone) in a workspace, and an organization they don't own.
async function memberWithHistory() {
  const { owner, orgId } = await orgOwnedByNewUser("Northwind");
  const member = await addMember(orgId, "Admin");
  await db.update(users).set({ passwordHash: await hashPassword("a-good-password"), displayName: "Esi" }).where(eq(users.id, member.userId));
  const ws = await createWorkspace(db, orgId, owner.userId, { name: "Policies", visibility: "organization" });
  const upload = await request(app)
    .post(`/api/v1/organizations/${orgId}/workspaces/${ws.id}/documents`)
    .set(as(owner.token))
    .set("Content-Type", "application/octet-stream")
    .set("X-File-Name", "leave.md")
    .send(Buffer.from("# Leave\nTwenty days a year."));
  const documentId = upload.body.data.document.id as string;
  const [chunk] = await db
    .insert(documentChunks)
    .values({
      documentId,
      workspaceId: ws.id,
      organizationId: orgId,
      position: 0,
      content: "Twenty days a year — the organization's text, which the export leaves out.",
      section: "Leave",
      page: null,
      embedding: Array(EMBEDDING_DIMENSIONS).fill(0),
    })
    .returning();
  const [convo] = await db
    .insert(conversations)
    .values({ organizationId: orgId, userId: member.userId, workspaceId: ws.id, title: "Leave days" })
    .returning();
  await db.insert(messages).values({ conversationId: convo!.id, role: "user", content: "How many leave days?", createdAt: new Date(Date.now() - 1000) });
  const [answer] = await db
    .insert(messages)
    .values({ conversationId: convo!.id, role: "assistant", content: "Twenty days a year [1].", model: "test" })
    .returning();
  await db.insert(citations).values([
    { messageId: answer!.id, number: 1, chunkId: chunk!.id },
    { messageId: answer!.id, number: 2, chunkId: null },
  ]);
  await db.insert(answerFeedback).values({ messageId: answer!.id, rating: "down", reason: "incomplete", comment: "Part-time?" });
  return { owner, member, orgId };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("GET /api/v1/auth/me/export", () => {
  it("gives the person everything Atlas keeps about them, as a file", async () => {
    const { member } = await memberWithHistory();

    const res = await exportFor(member.token);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="atlas-export-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(res.headers["cache-control"]).toBe("no-store");

    const data = JSON.parse(res.text);
    expect(data).toMatchObject({
      format: "atlas-account-export",
      version: 1,
      account: { id: member.userId, email: member.email, displayName: "Esi", signIn: { password: true, google: null }, googleCalendar: null },
      organizations: [{ name: "Northwind", role: "Admin", status: "active", owner: false }],
      agentRuns: [],
    });
    expect(data.sessions).toHaveLength(1);
    expect(data.conversations).toEqual([
      expect.objectContaining({
        title: "Leave days",
        organization: "Northwind",
        workspace: "Policies",
        messages: [
          expect.objectContaining({ role: "user", content: "How many leave days?" }),
          expect.objectContaining({
            role: "assistant",
            content: "Twenty days a year [1].",
            sources: [
              { number: 1, document: "leave.md", section: "Leave", page: null },
              { number: 2, document: null, section: null, page: null },
            ],
            feedback: { rating: "down", reason: "incomplete", comment: "Part-time?" },
          }),
        ],
      }),
    ]);
  });

  it("holds no secrets and none of the organization's document text", async () => {
    const { member } = await memberWithHistory();
    const text = (await exportFor(member.token)).text;
    expect(text).not.toMatch(/argon2|refreshTokenHash|refresh_token|previousTokenHash/i);
    expect(text).not.toContain("which the export leaves out");
  });

  it("holds only the caller's own conversations", async () => {
    const { owner, member } = await memberWithHistory();
    const data = JSON.parse((await exportFor(owner.token)).text);
    expect(data.account.id).toBe(owner.userId);
    expect(data.conversations).toEqual([]);
    expect(data.organizations).toEqual([expect.objectContaining({ name: "Northwind", role: "Owner", owner: true })]);
    expect(JSON.stringify(data)).not.toContain(member.email);
  });

  it("is recorded on the person's own audit chain", async () => {
    const { member } = await memberWithHistory();
    await exportFor(member.token);
    const events = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.chain, `user:${member.userId}`), eq(auditEvents.action, "account.exported")));
    expect(events).toHaveLength(1);
    // And shows up in the next export, with when and where.
    const data = JSON.parse((await exportFor(member.token)).text);
    expect(data.accountEvents).toContainEqual(expect.objectContaining({ action: "account.exported" }));
  });

  it("needs a signed-in session", async () => {
    expect((await request(app).get("/api/v1/auth/me/export")).status).toBe(401);
  });
});
