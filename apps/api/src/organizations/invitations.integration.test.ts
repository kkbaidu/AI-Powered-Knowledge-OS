import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { emailOutbox, organizationInvitations, organizationMembers, users } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { hashRefreshToken } from "../auth/tokens.js";
import { assertDatabaseReady, expectPgError, unique } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { tenantFixtures } from "../test/tenants.js";
import { findMembership } from "./organizations.repository.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { signedInUser, orgOwnedByNewUser, roleId, addMember, cleanup } = tenantFixtures(db);

const url = (orgId: string, id = "") => `/api/v1/organizations/${orgId}/invitations/${id}`;
const bearer = (token: string) => `Bearer ${token}`;
const invite = (token: string, orgId: string, email: string, role = "Member") =>
  request(app).post(url(orgId)).set("Authorization", bearer(token)).send({ email, role });
const list = (token: string, orgId: string) => request(app).get(url(orgId)).set("Authorization", bearer(token));
const revoke = (token: string, orgId: string, id: string) =>
  request(app).delete(url(orgId, id)).set("Authorization", bearer(token));
const accept = (userToken: string, token: string) =>
  request(app).post("/api/v1/invitations/accept").set("Authorization", bearer(userToken)).send({ token });

const roleOf = async (organizationId: string, userId: string) =>
  (await findMembership(db, { organizationId, userId }))?.role;

// A new organization with one pending invitation for `guest`.
async function invited(role = "Member") {
  const { owner, orgId } = await orgOwnedByNewUser();
  const guest = await signedInUser();
  const res = await invite(owner.token, orgId, guest.email, role);
  expect(res.status).toBe(201);
  return { owner, orgId, guest, token: res.body.data.token as string, id: res.body.data.invitation.id as string };
}

async function expectInvalid(userToken: string, token: string) {
  const res = await accept(userToken, token);
  expect(res.status).toBe(404);
  expect(res.body.error.code).toBe("INVITATION_INVALID");
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("inviting", () => {
  it("returns the token once, stores only its hash, and expires in 7 days", async () => {
    const { owner, orgId, guest, token, id } = await invited();

    const [row] = await db.select().from(organizationInvitations).where(eq(organizationInvitations.id, id));
    expect(row!.tokenHash).toBe(hashRefreshToken(token));
    expect(JSON.stringify(row)).not.toContain(token);
    const days = (row!.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);

    const listed = await list(owner.token, orgId);
    expect(listed.body.data.invitations).toEqual([
      { id, email: guest.email, role: "Member", invitedBy: owner.userId, expiresAt: expect.any(String), undeliverable: null },
    ]);
  });

  it("emails the invitee a link carrying the token after #, in the same transaction", async () => {
    const { orgId, guest, token } = await invited("Developer");

    const emails = await db.select().from(emailOutbox).where(eq(emailOutbox.organizationId, orgId));
    expect(emails).toHaveLength(1);
    const [email] = emails;
    expect(email).toMatchObject({ kind: "invitation", toAddress: guest.email, status: "pending" });
    expect(email!.subject).toMatch(/invited you to .+ on Atlas/);
    const link = `http://localhost:3000/#invitation=${token}`;
    expect(email!.textBody).toContain(link);
    expect(email!.htmlBody).toContain(link);
    expect(email!.textBody).toContain("as Developer");
  });

  it("queues no email when the invitation is refused", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const developer = await addMember(orgId, "Developer");

    expect((await invite(owner.token, orgId, developer.email)).body.error.code).toBe("ALREADY_MEMBER");
    expect((await invite(developer.token, orgId, `${unique("x")}@example.com`)).status).toBe(403);
    expect(await db.select().from(emailOutbox).where(eq(emailOutbox.organizationId, orgId))).toEqual([]);
  });

  it("answers the same way whether or not the address has an account", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const registered = await signedInUser();

    const a = await invite(owner.token, orgId, registered.email);
    const b = await invite(owner.token, orgId, `${unique("nobody")}@example.com`);

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(Object.keys(a.body.data.invitation)).toEqual(Object.keys(b.body.data.invitation));
    expect(a.headers["cache-control"]).toBe("no-store");
  });

  it("is refused without member.invite, for a role above your own, and for a current member", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const developer = await addMember(orgId, "Developer");
    const email = `${unique("x")}@example.com`;

    expect((await invite(developer.token, orgId, email)).body.error.code).toBe("PERMISSION_DENIED");
    expect((await list(developer.token, orgId)).status).toBe(403);
    expect((await invite(admin.token, orgId, email, "Owner")).body.error.code).toBe("ROLE_ABOVE_YOUR_OWN");
    expect((await invite(owner.token, orgId, developer.email.toUpperCase())).body.error.code).toBe("ALREADY_MEMBER");
    expect((await invite(owner.token, orgId, email, "King")).body.error.code).toBe("ROLE_NOT_FOUND");
    expect((await invite(owner.token, orgId, "not-an-email")).status).toBe(422);
  });

  it("replaces the pending invitation when the same person is invited again", async () => {
    const { owner, orgId, guest, token: oldToken } = await invited("Viewer");
    const again = await invite(owner.token, orgId, guest.email.toUpperCase(), "Developer");

    expect((await list(owner.token, orgId)).body.data.invitations).toHaveLength(1);
    await expectInvalid(guest.token, oldToken);
    expect((await accept(guest.token, again.body.data.token)).body.data.role).toBe("Developer");
  });
});

const lookup = (token: string) => request(app).post("/api/v1/invitations/lookup").send({ token });

describe("looking up an invitation from its link", () => {
  it("says who invited whom to what, without signing in, and does not use it up", async () => {
    const { owner, orgId, guest, token } = await invited("Developer");

    const res = await lookup(token);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data.invitation).toEqual({
      organizationName: expect.any(String),
      inviterName: owner.email,
      role: "Developer",
      email: guest.email,
      expiresAt: expect.any(String),
    });

    expect((await accept(guest.token, token)).status).toBe(200);
    expect(await roleOf(orgId, guest.userId)).toBe("Developer");
  });

  it("gives one answer for unknown, revoked and used invitations", async () => {
    const { owner, orgId, guest, token, id } = await invited();
    expect((await lookup("not-a-real-token")).body.error.code).toBe("INVITATION_INVALID");

    expect((await revoke(owner.token, orgId, id)).status).toBe(204);
    const revoked = await lookup(token);
    expect([revoked.status, revoked.body.error.code]).toEqual([404, "INVITATION_INVALID"]);

    const again = await invite(owner.token, orgId, guest.email);
    await accept(guest.token, again.body.data.token);
    expect((await lookup(again.body.data.token)).body.error.code).toBe("INVITATION_INVALID");
  });
});

describe("roles", () => {
  const rolesOf = async (token: string, orgId: string) =>
    (await request(app).get(`/api/v1/organizations/${orgId}/roles`).set("Authorization", bearer(token))).body.data.roles as {
      name: string;
      permissions: string[];
      assignable: boolean;
    }[];

  it("lists every role, most permissions first, and which ones the caller could give", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const viewer = await addMember(orgId, "Viewer");

    const forOwner = await rolesOf(owner.token, orgId);
    expect(forOwner.map((r) => r.name)).toEqual(["Owner", "Admin", "Developer", "Member", "Viewer"]);
    expect(forOwner.every((r) => r.assignable)).toBe(true);
    expect(forOwner.find((r) => r.name === "Viewer")!.permissions).toEqual(["document.read", "workspace.read"]);

    const forAdmin = await rolesOf(admin.token, orgId);
    expect(forAdmin.filter((r) => !r.assignable).map((r) => r.name)).toEqual(["Owner"]);
    expect((await rolesOf(viewer.token, orgId)).filter((r) => r.assignable).map((r) => r.name)).toEqual(["Viewer"]);
  });

  it("is only for members", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const stranger = await signedInUser();
    const res = await request(app).get(`/api/v1/organizations/${orgId}/roles`).set("Authorization", bearer(stranger.token));
    expect(res.status).toBe(404);
  });
});

describe("accepting", () => {
  it("makes the invited person a member with the invited role", async () => {
    const { orgId, guest, token } = await invited("Developer");

    const res = await accept(guest.token, token);

    expect(res.status).toBe(200);
    expect(res.body.data.organization.id).toBe(orgId);
    expect(res.body.data.role).toBe("Developer");
    expect(await roleOf(orgId, guest.userId)).toBe("Developer");
  });

  it("works only once, even after the person has left", async () => {
    const { orgId, guest, token } = await invited();
    await accept(guest.token, token);
    await expectInvalid(guest.token, token);

    await db.delete(organizationMembers).where(
      and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, guest.userId)),
    );
    await expectInvalid(guest.token, token);
    expect(await roleOf(orgId, guest.userId)).toBeUndefined();
  });

  it("lets exactly one of several simultaneous accepts through", async () => {
    const { guest, token } = await invited();
    const results = await Promise.all(Array.from({ length: 5 }, () => accept(guest.token, token)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 404, 404, 404, 404]);
  });

  it("refuses someone signed in with another address, and leaves the invitation usable", async () => {
    const { orgId, guest, token } = await invited();
    const thief = await signedInUser();

    const res = await accept(thief.token, token);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("INVITATION_EMAIL_MISMATCH");
    expect(JSON.stringify(res.body)).not.toContain(guest.email);
    expect(await roleOf(orgId, thief.userId)).toBeUndefined();
    expect((await accept(guest.token, token)).status).toBe(200);
  });

  it("refuses an expired, unknown or revoked invitation", async () => {
    const expired = await invited();
    await db
      .update(organizationInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(organizationInvitations.id, expired.id));
    await expectInvalid(expired.guest.token, expired.token);
    expect((await list(expired.owner.token, expired.orgId)).body.data.invitations).toEqual([]);

    await expectInvalid(expired.guest.token, "A".repeat(43));

    const revoked = await invited();
    expect((await revoke(revoked.owner.token, revoked.orgId, revoked.id)).status).toBe(204);
    await expectInvalid(revoked.guest.token, revoked.token);
  });

  it("requires signing in", async () => {
    const res = await request(app).post("/api/v1/invitations/accept").send({ token: "x" });
    expect(res.status).toBe(401);
  });
});

describe("an invitation is only as good as its inviter", () => {
  async function invitedByAdmin() {
    const { orgId } = await orgOwnedByNewUser();
    const admin = await addMember(orgId, "Admin");
    const guest = await signedInUser();
    const res = await invite(admin.token, orgId, guest.email, "Admin");
    const isAdmin = and(
      eq(organizationMembers.organizationId, orgId),
      eq(organizationMembers.userId, admin.userId),
    );
    return { orgId, admin, guest, isAdmin, token: res.body.data.token as string };
  }

  it("stops working when the inviter is removed", async () => {
    const t = await invitedByAdmin();
    await db.delete(organizationMembers).where(t.isAdmin);
    await expectInvalid(t.guest.token, t.token);
    expect(await roleOf(t.orgId, t.guest.userId)).toBeUndefined();
  });

  it("stops working when the inviter is demoted below the invited role", async () => {
    const t = await invitedByAdmin();
    await db.update(organizationMembers).set({ roleId: await roleId(t.orgId, "Viewer") }).where(t.isAdmin);
    await expectInvalid(t.guest.token, t.token);
  });

  it("stops working when the inviter's account is suspended", async () => {
    const t = await invitedByAdmin();
    await db.update(users).set({ status: "suspended" }).where(eq(users.id, t.admin.userId));
    await expectInvalid(t.guest.token, t.token);
  });
});

describe("tenant isolation", () => {
  it("does not let an outsider invite, list or revoke", async () => {
    const { orgId, id, guest } = await invited();
    const other = await orgOwnedByNewUser();

    expect((await invite(other.owner.token, orgId, other.owner.email)).status).toBe(404);
    expect((await list(other.owner.token, orgId)).status).toBe(404);
    expect((await revoke(other.owner.token, orgId, id)).status).toBe(404);
    // and not through their own organization either
    expect((await revoke(other.owner.token, other.orgId, id)).status).toBe(404);
    expect((await revoke(other.owner.token, other.orgId, "nope")).status).toBe(404);

    const rows = await db.select().from(organizationInvitations).where(eq(organizationInvitations.id, id));
    expect(rows.map((r) => r.email)).toEqual([guest.email]);
  });

  it("the database rejects an invitation whose role is from another organization", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();
    const foreignRole = await roleId(b.orgId, "Owner");
    const code = await expectPgError(() =>
      db.insert(organizationInvitations).values({
        organizationId: a.orgId,
        email: "x@example.com",
        roleId: foreignRole,
        tokenHash: unique("hash"),
        invitedBy: a.owner.userId,
        expiresAt: new Date(),
      }),
    );
    expect(code).toBe("23503");
  });
});
