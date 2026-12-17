import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import {
  auditEvents,
  conversations,
  documents,
  emailOutbox,
  organizationMembers,
  sessions,
  users,
} from "../db/schema/index.js";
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
const { orgOwnedByNewUser, addMember, signedInUser, cleanup } = tenantFixtures(db);
const PASSWORD = "correct-horse-battery";
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const del = (token: string, body: object) => request(app).delete("/api/v1/auth/me").set(as(token)).send(body);
const userRow = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0];

// A member (not the owner) of someone's organization, with a password, a conversation and
// a document they uploaded.
async function memberWithData() {
  const { owner, orgId } = await orgOwnedByNewUser("Northwind");
  const member = await addMember(orgId, "Admin");
  await db.update(users).set({ passwordHash: await hashPassword(PASSWORD) }).where(eq(users.id, member.userId));
  const ws = await createWorkspace(db, orgId, owner.userId, { name: "Docs", visibility: "organization" });
  const upload = await request(app)
    .post(`/api/v1/organizations/${orgId}/workspaces/${ws.id}/documents`)
    .set(as(member.token))
    .set("Content-Type", "application/octet-stream")
    .set("X-File-Name", "notes.txt")
    .send(Buffer.from("Some notes."));
  expect(upload.status).toBe(201);
  await db.insert(conversations).values({ organizationId: orgId, userId: member.userId, title: "Mine" });
  await db.insert(emailOutbox).values({ kind: "password_reset", toAddress: member.email, subject: "Reset", textBody: "link" });
  return { owner, member, orgId, documentId: upload.body.data.document.id as string };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("DELETE /api/v1/auth/me", () => {
  it("deletes the account and what is only theirs, keeps what the organization owns, and records it", async () => {
    const { member, orgId, documentId } = await memberWithData();

    const res = await del(member.token, { password: PASSWORD });
    expect(res.status).toBe(204);
    expect(String(res.headers["set-cookie"])).toMatch(/refresh_token=;/);

    expect(await userRow(member.userId)).toBeUndefined();
    expect(await db.select().from(sessions).where(eq(sessions.userId, member.userId))).toEqual([]);
    expect(await db.select().from(organizationMembers).where(eq(organizationMembers.userId, member.userId))).toEqual([]);
    expect(await db.select().from(conversations).where(eq(conversations.userId, member.userId))).toEqual([]);
    expect(await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, member.email))).toEqual([]);
    // The organization keeps the document, no longer naming who uploaded it.
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc).toMatchObject({ uploadedBy: null });

    const [left] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.organizationId, orgId), eq(auditEvents.action, "member.left")));
    expect(left).toMatchObject({ actorUserId: member.userId, metadata: { role: "Admin", accountDeleted: true } });
    const [deleted] = await db.select().from(auditEvents).where(eq(auditEvents.chain, `user:${member.userId}`));
    expect(deleted).toMatchObject({ action: "account.deleted", metadata: { organizationsLeft: 1 } });

    // The token still in hand is dead.
    expect((await request(app).get("/api/v1/auth/me").set(as(member.token))).status).toBe(401);
  });

  it("needs the password when the account has one", async () => {
    const { member } = await memberWithData();
    for (const body of [{}, { password: "wrong-password-here" }, { email: member.email }]) {
      const res = await del(member.token, body);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("WRONG_PASSWORD");
    }
    expect(await userRow(member.userId)).toBeDefined();
  });

  it("needs the email typed out when the account signs in with Google only", async () => {
    const user = await signedInUser(); // no password
    expect((await del(user.token, { email: "someone-else@example.com" })).status).toBe(409);
    expect(await userRow(user.userId)).toBeDefined();
    expect((await del(user.token, { email: user.email.toUpperCase() })).status).toBe(204);
    expect(await userRow(user.userId)).toBeUndefined();
  });

  it("is refused while the person owns an organization, and names it", async () => {
    const { owner, orgId } = await orgOwnedByNewUser("Harbour Legal");
    const res = await del(owner.token, { email: owner.email });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: "OWNS_ORGANIZATIONS" });
    expect(res.body.error.message).toContain("Harbour Legal");
    expect(await userRow(owner.userId)).toBeDefined();

    // Once the organization is deleted, the account can go.
    expect((await request(app).delete(`/api/v1/organizations/${orgId}`).set(as(owner.token)).send({ name: "Harbour Legal" })).status).toBe(204);
    expect((await del(owner.token, { email: owner.email })).status).toBe(204);
  });

  it("needs a signed-in session", async () => {
    expect((await request(app).delete("/api/v1/auth/me").send({ email: "x@example.com" })).status).toBe(401);
  });
});
