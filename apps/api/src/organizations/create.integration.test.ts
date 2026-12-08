import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { organizationMembers, organizations, permissions, roles, sessions, users } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { DEFAULT_ROLES } from "../db/seed-data.js";
import { assertDatabaseReady, unique } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { signAccessToken } from "../auth/accessTokens.js";
import { generateRefreshToken, hashRefreshToken } from "../auth/tokens.js";
import { createOrganization } from "./organizations.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });

const createdUserIds: string[] = [];

async function signedInUser() {
  const [user] = await db
    .insert(users)
    .values({ email: `${unique("org")}@example.com`, status: "active" })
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

const create = (token: string | undefined, body: object) => {
  const req = request(app).post("/api/v1/organizations");
  return (token ? req.set("Authorization", `Bearer ${token}`) : req).send(body);
};
const bySlug = (slug: string) => db.select().from(organizations).where(eq(organizations.slug, slug));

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

describe("POST /api/v1/organizations", () => {
  it("creates the organization, its default roles and the caller's Owner membership", async () => {
    const { userId, token } = await signedInUser();
    const slug = unique("acme");

    const res = await create(token, { name: "Acme Inc", slug });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      success: true,
      data: {
        organization: { id: expect.any(String), name: "Acme Inc", slug, createdAt: expect.any(String) },
        role: "Owner",
      },
    });

    const orgId = res.body.data.organization.id as string;
    expect((await bySlug(slug))[0]!.ownerId).toBe(userId);
    const orgRoles = await db.select().from(roles).where(eq(roles.organizationId, orgId));
    expect(orgRoles.map((r) => r.name).sort()).toEqual(Object.keys(DEFAULT_ROLES).sort());
    const members = await db
      .select({ userId: organizationMembers.userId, role: roles.name, status: organizationMembers.status })
      .from(organizationMembers)
      .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
      .where(eq(organizationMembers.organizationId, orgId));
    expect(members).toEqual([{ userId, role: "Owner", status: "active" }]);
  });

  it("makes the caller the owner even if the body names someone else", async () => {
    const caller = await signedInUser();
    const other = await signedInUser();
    const slug = unique("acme");

    expect((await create(caller.token, { name: "Acme", slug, ownerId: other.userId })).status).toBe(201);
    expect((await bySlug(slug))[0]!.ownerId).toBe(caller.userId);
  });

  it("returns 409 ORGANIZATION_SLUG_TAKEN for a slug in use", async () => {
    const a = await signedInUser();
    const b = await signedInUser();
    const slug = unique("acme");
    await create(a.token, { name: "First", slug });

    const res = await create(b.token, { name: "Second", slug });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ORGANIZATION_SLUG_TAKEN");
    expect((await bySlug(slug)).map((o) => o.name)).toEqual(["First"]);
  });

  it("lets exactly one of several simultaneous requests for a slug win", async () => {
    const { token } = await signedInUser();
    const slug = unique("race");

    const results = await Promise.all(Array.from({ length: 5 }, () => create(token, { name: "Race", slug })));

    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await bySlug(slug)).toHaveLength(1);
  });

  it("requires authentication, before looking at the body", async () => {
    const res = await create(undefined, {});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("AUTH_REQUIRED");
  });

  it("refuses a revoked session even though its access token has not expired", async () => {
    const { sessionId, token } = await signedInUser();
    await db.update(sessions).set({ revoked: true }).where(eq(sessions.id, sessionId));
    const slug = unique("acme");

    const res = await create(token, { name: "Acme", slug });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("SESSION_REVOKED");
    expect(await bySlug(slug)).toHaveLength(0);
  });

  it("returns 422 for an invalid body", async () => {
    const { token } = await signedInUser();
    const res = await create(token, { name: "", slug: "Not A Slug" });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("createOrganization", () => {
  it("saves nothing when a later step fails", async () => {
    const { userId } = await signedInUser();
    const slug = unique("atomic");
    const undo = new Error("undo the outer transaction");

    // Break provisioning by removing a permission, inside an outer transaction that is
    // always rolled back, so the shared catalogue is never really changed.
    await expect(
      db.transaction(async (tx) => {
        await tx.delete(permissions).where(eq(permissions.name, "document.read"));
        await expect(createOrganization(tx, userId, { name: "Atomic", slug })).rejects.toThrow(
          "Permission not seeded",
        );
        // Checked in here: the organization row was inserted first and must already be gone.
        expect(await tx.select().from(organizations).where(eq(organizations.slug, slug))).toHaveLength(0);
        throw undo;
      }),
    ).rejects.toBe(undo);
  });
});
