import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { organizationMembers, permissions, rolePermissions, roles } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { assertDatabaseReady } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { tenantFixtures } from "../test/tenants.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { signedInUser, orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

const url = (orgId: string, userId = "") => `/api/v1/organizations/${orgId}/members/${userId}`;
const list = (token: string, orgId: string) => request(app).get(url(orgId)).set("Authorization", `Bearer ${token}`);
const setRole = (token: string, orgId: string, userId: string, role: string) =>
  request(app).patch(url(orgId, userId)).set("Authorization", `Bearer ${token}`).send({ role });
const remove = (token: string, orgId: string, userId: string) =>
  request(app).delete(url(orgId, userId)).set("Authorization", `Bearer ${token}`);

// The role stored in the database, or undefined if the user is not a member.
async function storedRole(orgId: string, userId: string) {
  const [row] = await db
    .select({ role: roles.name })
    .from(organizationMembers)
    .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
    .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, userId)));
  return row?.role;
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("GET members", () => {
  it("lists the organization's members to any member, without password material", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const viewer = await addMember(orgId, "Viewer");
    await orgOwnedByNewUser(); // someone else's organization

    const res = await list(viewer.token, orgId);

    expect(res.status).toBe(200);
    expect(res.body.data.members.map((m: { email: string; role: string }) => [m.email, m.role])).toEqual([
      [owner.email, "Owner"],
      [viewer.email, "Viewer"],
    ]);
    expect(Object.keys(res.body.data.members[0]).sort()).toEqual(
      ["displayName", "email", "joinedAt", "owner", "role", "status", "userId"],
    );
  });
});

describe("tenant isolation", () => {
  it("gives an outsider 404 on every member route and changes nothing", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();
    const victim = await addMember(b.orgId, "Member");

    for (const res of [
      await list(a.owner.token, b.orgId),
      await setRole(a.owner.token, b.orgId, victim.userId, "Viewer"),
      await remove(a.owner.token, b.orgId, victim.userId),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("ORGANIZATION_NOT_FOUND");
    }
    expect(await storedRole(b.orgId, victim.userId)).toBe("Member");
  });

  it("cannot reach another organization's member through your own organization", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();
    const victim = await addMember(b.orgId, "Member");

    const res = await remove(a.owner.token, a.orgId, victim.userId);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("MEMBER_NOT_FOUND");
    expect(await storedRole(b.orgId, victim.userId)).toBe("Member");
  });
});

describe("changing a role", () => {
  it("lets an Admin change someone below them, up to Admin", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const member = await addMember(orgId, "Member");

    const res = await setRole(admin.token, orgId, member.userId, "Admin");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ userId: member.userId, role: "Admin" });
    expect(await storedRole(orgId, member.userId)).toBe("Admin");
  });

  it("does not let an Admin promote anyone to Owner, themselves included", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const member = await addMember(orgId, "Member");

    for (const target of [admin, member]) {
      const res = await setRole(admin.token, orgId, target.userId, "Owner");
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("ROLE_ABOVE_YOUR_OWN");
    }
    expect(await storedRole(orgId, admin.userId)).toBe("Admin");
    expect(await storedRole(orgId, member.userId)).toBe("Member");
  });

  it("does not let an Admin demote or remove a second Owner, but an Owner can", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const coOwner = await addMember(orgId, "Member");
    expect((await setRole(owner.token, orgId, coOwner.userId, "Owner")).status).toBe(200);

    expect((await setRole(admin.token, orgId, coOwner.userId, "Viewer")).status).toBe(403);
    expect((await remove(admin.token, orgId, coOwner.userId)).status).toBe(403);
    expect(await storedRole(orgId, coOwner.userId)).toBe("Owner");

    expect((await setRole(owner.token, orgId, coOwner.userId, "Viewer")).status).toBe(200);
  });

  it("compares permissions, not role names: a custom role above your own is refused", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const member = await addMember(orgId, "Member");
    const [custom] = await db.insert(roles).values({ organizationId: orgId, name: "Helper" }).returning();
    const [billing] = await db.select().from(permissions).where(eq(permissions.name, "billing.manage"));
    await db.insert(rolePermissions).values({ roleId: custom!.id, permissionId: billing!.id });

    expect((await setRole(admin.token, orgId, member.userId, "Helper")).status).toBe(403);
  });

  it.each(["Developer", "Member", "Viewer"])("is refused for a %s, even on themselves", async (role) => {
    const { orgId } = await orgOwnedByNewUser();
    const user = await addMember(orgId, role);
    const res = await setRole(user.token, orgId, user.userId, "Viewer");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("PERMISSION_DENIED");
  });

  it("returns 404 for an unknown role, an unknown member and a malformed id, and 422 for no role", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Member");
    const stranger = await signedInUser();

    expect((await setRole(owner.token, orgId, member.userId, "King")).body.error.code).toBe("ROLE_NOT_FOUND");
    expect((await setRole(owner.token, orgId, stranger.userId, "Viewer")).body.error.code).toBe("MEMBER_NOT_FOUND");
    expect((await setRole(owner.token, orgId, "nope", "Viewer")).body.error.code).toBe("MEMBER_NOT_FOUND");
    expect((await setRole(owner.token, orgId, member.userId, "")).status).toBe(422);
  });
});

describe("removing a member", () => {
  it("ends their access at once, with the token they already hold", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const member = await addMember(orgId, "Member");
    expect((await list(member.token, orgId)).status).toBe(200);

    expect((await remove(admin.token, orgId, member.userId)).status).toBe(204);

    expect((await list(member.token, orgId)).status).toBe(404);
  });

  it("needs member.remove to remove others, but anyone can leave", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const viewer = await addMember(orgId, "Viewer");
    const other = await addMember(orgId, "Viewer");

    expect((await remove(viewer.token, orgId, other.userId)).status).toBe(403);
    expect((await remove(viewer.token, orgId, viewer.userId)).status).toBe(204);
    expect(await storedRole(orgId, viewer.userId)).toBeUndefined();
    expect(await storedRole(orgId, other.userId)).toBe("Viewer");
  });
});

describe("the organization's owner", () => {
  it("cannot be demoted, removed or leave, even by another Owner", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const coOwner = await addMember(orgId, "Owner");

    for (const res of [
      await setRole(coOwner.token, orgId, owner.userId, "Viewer"),
      await remove(coOwner.token, orgId, owner.userId),
      await setRole(owner.token, orgId, owner.userId, "Viewer"),
      await remove(owner.token, orgId, owner.userId),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("ORGANIZATION_OWNER_PROTECTED");
    }
    expect(await storedRole(orgId, owner.userId)).toBe("Owner");
  });
});

describe("concurrency", () => {
  it("when two Admins demote each other at the same moment, only one succeeds", async () => {
    // Repeated, because without the lock the bad interleaving is likely but not certain.
    for (let i = 0; i < 5; i++) {
      const { orgId } = await orgOwnedByNewUser();
      const a = await addMember(orgId, "Admin");
      const b = await addMember(orgId, "Admin");

      const results = await Promise.all([
        setRole(a.token, orgId, b.userId, "Viewer"),
        setRole(b.token, orgId, a.userId, "Viewer"),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
      const left = [await storedRole(orgId, a.userId), await storedRole(orgId, b.userId)];
      expect(left.sort()).toEqual(["Admin", "Viewer"]);
    }
  });
});
