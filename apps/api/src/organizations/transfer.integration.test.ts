import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { auditEvents, organizationMembers, organizations, users } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { orgOwnedByNewUser, addMember, signedInUser, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const transfer = (orgId: string, token: string, userId: string) =>
  request(app).put(`/api/v1/organizations/${orgId}/owner`).set(as(token)).send({ userId });
const ownerOf = async (orgId: string) => (await db.select().from(organizations).where(eq(organizations.id, orgId)))[0]?.ownerId;
const members = async (orgId: string, token: string) =>
  (await request(app).get(`/api/v1/organizations/${orgId}/members`).set(as(token))).body.data.members as {
    userId: string;
    role: string;
    owner: boolean;
  }[];

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("PUT /api/v1/organizations/:id/owner", () => {
  it("makes the member the owner, the previous owner an Admin, and records it", async () => {
    const { owner, orgId } = await orgOwnedByNewUser("Harbour");
    const next = await addMember(orgId, "Member");

    const res = await transfer(orgId, owner.token, next.userId);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ ownerId: next.userId, role: "Admin" });

    expect(await ownerOf(orgId)).toBe(next.userId);
    const list = await members(orgId, next.token);
    expect(list.find((m) => m.userId === next.userId)).toMatchObject({ role: "Owner", owner: true });
    expect(list.find((m) => m.userId === owner.userId)).toMatchObject({ role: "Admin", owner: false });

    const [event] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.organizationId, orgId), eq(auditEvents.action, "organization.ownership_transferred")));
    expect(event).toMatchObject({ actorUserId: owner.userId, targetId: next.userId });
    expect(event?.metadata).toEqual({
      newOwnerRole: { from: "Member", to: "Owner" },
      previousOwnerRole: { from: "Owner", to: "Admin" },
    });

    // The new owner is protected as owners are; the old one is not, and can now leave.
    const demote = await request(app).patch(`/api/v1/organizations/${orgId}/members/${next.userId}`).set(as(owner.token)).send({ role: "Member" });
    expect(demote.body.error.code).toBe("ORGANIZATION_OWNER_PROTECTED");
    const leave = await request(app).delete(`/api/v1/organizations/${orgId}/members/${owner.userId}`).set(as(owner.token));
    expect(leave.status).toBe(204);
  });

  it("only the owner can transfer, not another Owner or an Admin", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const coOwner = await addMember(orgId, "Owner");
    const admin = await addMember(orgId, "Admin");

    for (const actor of [coOwner, admin]) {
      const res = await transfer(orgId, actor.token, actor.userId === coOwner.userId ? admin.userId : coOwner.userId);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("NOT_THE_OWNER");
    }
  });

  it("refuses yourself, a non-member, an inactive member and an inactive account", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const stranger = await signedInUser();
    const suspended = await addMember(orgId, "Member");
    await db.update(organizationMembers).set({ status: "suspended" }).where(eq(organizationMembers.userId, suspended.userId));
    const locked = await addMember(orgId, "Member");
    await db.update(users).set({ status: "suspended" }).where(eq(users.id, locked.userId));

    expect((await transfer(orgId, owner.token, owner.userId)).body.error.code).toBe("ALREADY_THE_OWNER");
    expect((await transfer(orgId, owner.token, stranger.userId)).body.error.code).toBe("MEMBER_NOT_FOUND");
    expect((await transfer(orgId, owner.token, suspended.userId)).body.error.code).toBe("MEMBER_NOT_FOUND");
    expect((await transfer(orgId, owner.token, locked.userId)).body.error.code).toBe("ACCOUNT_NOT_ACTIVE");
    expect((await transfer(orgId, owner.token, "not-a-uuid")).status).toBe(422);
    expect(await ownerOf(orgId)).toBe(owner.userId);
  });

  it("lets the previous owner delete their account once it's handed over", async () => {
    const { owner, orgId } = await orgOwnedByNewUser("Keel");
    const next = await addMember(orgId, "Admin");
    const before = await request(app).delete("/api/v1/auth/me").set(as(owner.token)).send({ email: owner.email });
    expect(before.body.error.code).toBe("OWNS_ORGANIZATIONS");

    expect((await transfer(orgId, owner.token, next.userId)).status).toBe(200);
    const after = await request(app).delete("/api/v1/auth/me").set(as(owner.token)).send({ email: owner.email });
    expect(after.status).toBe(204);
    expect(await ownerOf(orgId)).toBe(next.userId);
  });

  it("an outsider learns nothing", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const stranger = await signedInUser();
    expect((await transfer(orgId, stranger.token, stranger.userId)).status).toBe(404);
  });
});
