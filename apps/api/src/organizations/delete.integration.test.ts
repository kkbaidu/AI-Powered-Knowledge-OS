import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import {
  auditEvents,
  conversations,
  documentChunks,
  documents,
  driveConnections,
  emailOutbox,
  fileDeletions,
  organizationMembers,
  organizations,
  users,
  workspaces,
} from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { REFRESH_TOKEN_CONTEXT } from "../connectors/driveSync.js";
import { removeDeletedFiles } from "../documents/fileDeletions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createSecretBox } from "../infra/secretBox.js";
import type { FileStorage } from "../infra/storage.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createFakeDrive } from "../test/drive.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const secrets = createSecretBox(randomBytes(32));
const fake = createFakeDrive();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({
  auth: testAuthConfig,
  pgPool: pool,
  redis,
  storage,
  documentQueue: noopDocumentQueue,
  rateLimiter: noopRateLimiter,
  appUrl: "http://app.test",
  drive: { google: fake.drive, secrets },
});
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

// An organization with a bit of everything: two workspaces with files, a conversation,
// a Drive connection, a member and an email waiting to go.
async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser("Acme Legal");
  const member = await addMember(orgId, "Admin");
  const keys: string[] = [];
  for (const name of ["Contracts", "Policies"]) {
    const ws = await createWorkspace(db, orgId, owner.userId, { name, visibility: "organization" });
    const res = await request(app)
      .post(`/api/v1/organizations/${orgId}/workspaces/${ws.id}/documents`)
      .set(as(owner.token))
      .set("Content-Type", "application/octet-stream")
      .set("X-File-Name", encodeURIComponent(`${name}.txt`))
      .send(Buffer.from(`The ${name} text.`));
    expect(res.status).toBe(201);
    keys.push(`${orgId}/${ws.id}/${res.body.data.document.id}`);
  }
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.organizationId, orgId)).limit(1);
  await db.insert(conversations).values({ organizationId: orgId, userId: owner.userId, title: "A question" });
  const googleEmail = `${crypto.randomUUID()}@example.com`;
  await db.insert(driveConnections).values({
    organizationId: orgId,
    workspaceId: ws!.id,
    connectedBy: owner.userId,
    googleEmail,
    refreshToken: secrets.seal("refresh-token", REFRESH_TOKEN_CONTEXT),
  });
  await db.insert(emailOutbox).values({ organizationId: orgId, kind: "invitation", toAddress: "new@example.com", subject: "Join", textBody: "link" });
  return { owner, member, orgId, keys, googleEmail };
}

const del = (token: string, orgId: string, name: unknown) =>
  request(app).delete(`/api/v1/organizations/${orgId}`).set(as(token)).send({ name });

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("DELETE /api/v1/organizations/:id", () => {
  it("deletes everything in the organization, queues its files and keeps the audit trail", async () => {
    const { owner, member, orgId, keys } = await setup();
    expect(keys.every((k) => storage.files.has(k))).toBe(true);

    const res = await del(owner.token, orgId, "Acme Legal");
    expect(res.status).toBe(204);

    expect(await db.select().from(organizations).where(eq(organizations.id, orgId))).toEqual([]);
    expect(await db.select().from(workspaces).where(eq(workspaces.organizationId, orgId))).toEqual([]);
    expect(await db.select().from(documents).where(eq(documents.organizationId, orgId))).toEqual([]);
    expect(await db.select().from(documentChunks).where(eq(documentChunks.organizationId, orgId))).toEqual([]);
    expect(await db.select().from(conversations).where(eq(conversations.organizationId, orgId))).toEqual([]);
    expect(await db.select().from(driveConnections).where(eq(driveConnections.organizationId, orgId))).toEqual([]);
    expect(await db.select().from(organizationMembers).where(eq(organizationMembers.organizationId, orgId))).toEqual([]);
    expect(await db.select().from(emailOutbox).where(eq(emailOutbox.organizationId, orgId))).toEqual([]);
    // People keep their accounts.
    expect(await db.select({ id: users.id }).from(users).where(inArray(users.id, [owner.userId, member.userId]))).toHaveLength(2);

    // The files wait for the worker: the row went, the file is still there.
    const queued = await db.select().from(fileDeletions).where(inArray(fileDeletions.storageKey, keys));
    expect(queued.map((q) => q.storageKey).sort()).toEqual([...keys].sort());
    expect(keys.every((k) => storage.files.has(k))).toBe(true);

    const events = await db.select().from(auditEvents).where(eq(auditEvents.organizationId, orgId));
    expect(events.map((e) => e.action)).toContain("organization.created");
    const deleted = events.find((e) => e.action === "organization.deleted");
    expect(deleted).toMatchObject({
      actorUserId: owner.userId,
      metadata: { name: "Acme Legal", workspaces: 2, documents: 2, members: 2, driveConnections: 1 },
    });
  });

  it("revokes the Drive grant at Google, unless another connection uses the account", async () => {
    const { owner, orgId } = await setup();
    const before = fake.revokedTokens.length;
    expect((await del(owner.token, orgId, "Acme Legal")).status).toBe(204);
    await expect.poll(() => fake.revokedTokens.length).toBe(before + 1);
    expect(fake.revokedTokens.at(-1)).toBe("refresh-token");

    // The same Google account still serves another organization: left alone.
    const other = await setup();
    const kept = await setup();
    await db.update(driveConnections).set({ googleEmail: kept.googleEmail }).where(eq(driveConnections.organizationId, other.orgId));
    const count = fake.revokedTokens.length;
    expect((await del(other.owner.token, other.orgId, "Acme Legal")).status).toBe(204);
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.revokedTokens.length).toBe(count);
  });

  it("needs the name typed exactly, and changes nothing otherwise", async () => {
    const { owner, orgId } = await setup();
    for (const name of ["acme legal", "Acme", ""]) {
      const res = await del(owner.token, orgId, name);
      expect(res.status, name).toBe(name === "" ? 422 : 409);
    }
    expect(await db.select().from(organizations).where(eq(organizations.id, orgId))).toHaveLength(1);
  });

  it("is for the owner only", async () => {
    const { member, orgId } = await setup();
    const res = await del(member.token, orgId, "Acme Legal");
    expect(res.status).toBe(403);
    expect(await db.select().from(organizations).where(eq(organizations.id, orgId))).toHaveLength(1);
  });

  it("refuses someone outside the organization", async () => {
    const { orgId } = await setup();
    const stranger = await orgOwnedByNewUser("Elsewhere");
    expect((await del(stranger.owner.token, orgId, "Acme Legal")).status).toBe(404);
  });
});

describe("removing deleted files", () => {
  it("removes queued files from storage and forgets them", async () => {
    const { owner, orgId, keys } = await setup();
    await del(owner.token, orgId, "Acme Legal");
    // Other tests' files may be due too; run until ours are gone.
    for (let i = 0; i < 10 && keys.some((k) => storage.files.has(k)); i++) await removeDeletedFiles(db, storage);
    expect(keys.some((k) => storage.files.has(k))).toBe(false);
    expect(await db.select().from(fileDeletions).where(inArray(fileDeletions.storageKey, keys))).toEqual([]);
  });

  it("keeps a file that storage refuses, and tries again later", async () => {
    // Due "now" by the test's own clock. Left to the database's default, the row could be
    // due a fraction of a millisecond after a JavaScript Date taken next (which drops the
    // microseconds), and so not due yet.
    const now = new Date();
    const key = `test/${crypto.randomUUID()}`;
    await db.insert(fileDeletions).values({ storageKey: key, nextAttemptAt: now });
    const failing: FileStorage = { ...storage, delete: async () => Promise.reject(new Error("storage is down")) };

    for (let i = 0; i < 10; i++) {
      const [row] = await db.select().from(fileDeletions).where(eq(fileDeletions.storageKey, key));
      if (row!.attempts > 0) break;
      await removeDeletedFiles(db, failing, now);
    }
    const [row] = await db.select().from(fileDeletions).where(eq(fileDeletions.storageKey, key));
    expect(row).toMatchObject({ attempts: 1, lastError: "storage is down" });
    expect(row!.nextAttemptAt.getTime()).toBe(now.getTime() + 60_000);

    // Not due yet: left alone. Due: removed.
    await removeDeletedFiles(db, storage, new Date(now.getTime() + 30_000));
    expect(await db.select().from(fileDeletions).where(eq(fileDeletions.storageKey, key))).toHaveLength(1);
    for (let i = 0; i < 10; i++) {
      if ((await db.select().from(fileDeletions).where(eq(fileDeletions.storageKey, key))).length === 0) break;
      await removeDeletedFiles(db, storage, new Date(now.getTime() + 61_000));
    }
    expect(await db.select().from(fileDeletions).where(eq(fileDeletions.storageKey, key))).toEqual([]);
  });
});
