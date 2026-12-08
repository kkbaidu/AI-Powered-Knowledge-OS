import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { organizationMembers, organizations, rolePermissions, roles, sessions, users } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { DEFAULT_ROLES } from "../db/seed-data.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { signAccessToken } from "../auth/accessTokens.js";
import { generateRefreshToken, hashRefreshToken } from "../auth/tokens.js";
import { errorHandler } from "../http/middleware/errorHandler.js";
import { requirePermission } from "../http/middleware/requireMembership.js";
import { createOrganization } from "./organizations.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });

const createdUserIds: string[] = [];

async function signedInUser() {
  const [user] = await db
    .insert(users)
    .values({ email: `${unique("access")}@example.com`, status: "active" })
    .returning();
  createdUserIds.push(user!.id);
  const [session] = await db
    .insert(sessions)
    .values({
      userId: user!.id,
      refreshTokenHash: hashRefreshToken(generateRefreshToken()),
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning();
  const token = await signAccessToken({ userId: user!.id, sessionId: session!.id }, testAuthConfig);
  return { userId: user!.id, sessionId: session!.id, token };
}

async function orgOwnedByNewUser(name = "Acme") {
  const owner = await signedInUser();
  const { organization } = await createOrganization(db, owner.userId, { name, slug: unique("acme") });
  return { owner, orgId: organization.id };
}

async function roleId(orgId: string, name: string) {
  const [role] = await db
    .select()
    .from(roles)
    .where(and(eq(roles.organizationId, orgId), eq(roles.name, name)));
  return role!.id;
}

async function addMember(orgId: string, role: string) {
  const user = await signedInUser();
  await db
    .insert(organizationMembers)
    .values({ organizationId: orgId, userId: user.userId, roleId: await roleId(orgId, role) });
  return user;
}

const isMember = (orgId: string, userId: string) =>
  and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, userId));

const URL = "/api/v1/organizations";
const get = (token: string, path = "") => request(app).get(URL + path).set("Authorization", `Bearer ${token}`);
const rename = (token: string, orgId: string, body: object = { name: "Renamed" }) =>
  request(app).patch(`${URL}/${orgId}`).set("Authorization", `Bearer ${token}`).send(body);
const storedName = async (orgId: string) =>
  (await db.select().from(organizations).where(eq(organizations.id, orgId)))[0]!.name;

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(organizations).where(inArray(organizations.ownerId, createdUserIds));
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  await pool.end();
});

describe("tenant isolation", () => {
  it("does not let the Owner of one organization read or change another", async () => {
    const a = await orgOwnedByNewUser("Tenant A");
    const b = await orgOwnedByNewUser("Tenant B");

    const read = await get(a.owner.token, `/${b.orgId}`);
    const write = await rename(a.owner.token, b.orgId);

    for (const res of [read, write]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("ORGANIZATION_NOT_FOUND");
      expect(JSON.stringify(res.body)).not.toContain("Tenant B");
    }
    expect(await storedName(b.orgId)).toBe("Tenant B");
  });

  it("answers identically for another tenant's id, an unknown id and a malformed id", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();

    const responses = await Promise.all(
      [b.orgId, crypto.randomUUID(), "not-a-uuid"].map((id) => get(a.owner.token, `/${id}`)),
    );

    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(responses[0]!.body);
    }
  });

  it("lists only the caller's own organizations, with their role in each", async () => {
    const a = await orgOwnedByNewUser("Tenant A");
    const b = await orgOwnedByNewUser("Tenant B");
    await orgOwnedByNewUser("Tenant C");
    await db.insert(organizationMembers).values({
      organizationId: b.orgId,
      userId: a.owner.userId,
      roleId: await roleId(b.orgId, "Viewer"),
    });

    const res = await get(a.owner.token);

    expect(res.status).toBe(200);
    expect(
      res.body.data.organizations.map((o: { id: string; role: string }) => [o.id, o.role]),
    ).toEqual([
      [a.orgId, "Owner"],
      [b.orgId, "Viewer"],
    ]);
  });

  it("applies the role held in the organization being accessed, not one held elsewhere", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();
    await db.insert(organizationMembers).values({
      organizationId: b.orgId,
      userId: a.owner.userId,
      roleId: await roleId(b.orgId, "Viewer"),
    });

    expect((await rename(a.owner.token, a.orgId)).status).toBe(200);
    expect((await rename(a.owner.token, b.orgId)).status).toBe(403);
  });
});

describe("permissions", () => {
  it.each(Object.keys(DEFAULT_ROLES))("reports exactly the permissions of the %s role", async (role) => {
    const { orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, role);

    const res = await get(member.token, `/${orgId}`);

    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe(role);
    expect([...res.body.data.permissions].sort()).toEqual([...DEFAULT_ROLES[role]!].sort());
  });

  it.each([
    ["Owner", 200],
    ["Admin", 200],
    ["Developer", 403],
    ["Member", 403],
    ["Viewer", 403],
  ])("%s renaming the organization gets %i", async (role, status) => {
    const { orgId } = await orgOwnedByNewUser("Before");
    const member = await addMember(orgId, role);

    const res = await rename(member.token, orgId, { name: "After" });

    expect(res.status).toBe(status);
    if (status === 403) expect(res.body.error.code).toBe("PERMISSION_DENIED");
    expect(await storedName(orgId)).toBe(status === 200 ? "After" : "Before");
  });

  it("checks the permission, not the role name: an Admin role without it is refused", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, await roleId(orgId, "Admin")));

    expect((await rename(admin.token, orgId)).status).toBe(403);
    // still a member: a role that grants nothing can read the organization itself
    const read = await get(admin.token, `/${orgId}`);
    expect(read.status).toBe(200);
    expect(read.body.data.permissions).toEqual([]);
  });

  it("changes only the name, even if the body tries to change the slug or owner", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const other = await signedInUser();
    const [before] = await db.select().from(organizations).where(eq(organizations.id, orgId));

    await rename(owner.token, orgId, { name: "New", slug: "hijacked", ownerId: other.userId });

    const [after] = await db.select().from(organizations).where(eq(organizations.id, orgId));
    expect(after).toMatchObject({ name: "New", slug: before!.slug, ownerId: owner.userId });
  });

  it("is a 500 (a bug, not a client error) when a route forgot requireMembership", async () => {
    const broken = express();
    broken.get("/", requirePermission("document.read"), (_req, res) => void res.json({ ok: true }));
    broken.use(errorHandler);
    expect((await request(broken).get("/")).status).toBe(500);
  });
});

describe("access changes take effect on the next request, with the same token", () => {
  it("removed member", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Admin");
    expect((await get(member.token, `/${orgId}`)).status).toBe(200);

    await db.delete(organizationMembers).where(isMember(orgId, member.userId));

    expect((await get(member.token, `/${orgId}`)).status).toBe(404);
  });

  it("demoted member", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Admin");
    expect((await rename(member.token, orgId)).status).toBe(200);

    await db
      .update(organizationMembers)
      .set({ roleId: await roleId(orgId, "Viewer") })
      .where(isMember(orgId, member.userId));

    expect((await rename(member.token, orgId)).status).toBe(403);
  });

  it("suspended member: refused, and the organization leaves their list", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Admin");
    await db.update(organizationMembers).set({ status: "suspended" }).where(isMember(orgId, member.userId));

    const res = await get(member.token, `/${orgId}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("MEMBERSHIP_SUSPENDED");
    expect((await get(member.token)).body.data.organizations).toEqual([]);
  });

  it("revoked session", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    await db.update(sessions).set({ revoked: true }).where(eq(sessions.id, owner.sessionId));
    expect((await get(owner.token, `/${orgId}`)).status).toBe(401);
    expect((await get(owner.token)).status).toBe(401);
  });
});
