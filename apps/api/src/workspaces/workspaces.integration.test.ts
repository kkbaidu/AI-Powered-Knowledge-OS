import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { organizationMembers, rolePermissions, workspaceMembers, workspaces } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { assertDatabaseReady, expectPgError } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { tenantFixtures } from "../test/tenants.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { signedInUser, orgOwnedByNewUser, roleId, addMember, cleanup } = tenantFixtures(db);

type Method = "get" | "post" | "patch" | "put" | "delete";
const call = (method: Method, token: string, orgId: string, path = "", body?: object) => {
  const url = `/api/v1/organizations/${orgId}/workspaces${path}`;
  const req = request(app)[method](url).set("Authorization", `Bearer ${token}`);
  return body ? req.send(body) : req;
};

async function createWs(token: string, orgId: string, visibility: "organization" | "private", name = "Docs") {
  const res = await call("post", token, orgId, "", { name, visibility });
  expect(res.status).toBe(201);
  return res.body.data.workspace.id as string;
}
const namesSeenBy = async (token: string, orgId: string) =>
  (await call("get", token, orgId)).body.data.workspaces.map((w: { name: string }) => w.name);

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("creating a workspace", () => {
  it("defaults to organization-wide and makes the creator a member", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const res = await call("post", owner.token, orgId, "", { name: "  Engineering " });

    expect(res.status).toBe(201);
    expect(res.body.data.workspace).toEqual({
      id: expect.any(String),
      name: "Engineering",
      visibility: "organization",
      archivedAt: null,
      createdAt: expect.any(String),
    });
    const members = await call("get", owner.token, orgId, `/${res.body.data.workspace.id}/members`);
    expect(members.body.data.members).toEqual([
      { userId: owner.userId, email: owner.email, displayName: null },
    ]);
  });

  it.each([["Admin", 201], ["Developer", 403], ["Member", 403], ["Viewer", 403]])(
    "%s gets %i",
    async (role, status) => {
      const { orgId } = await orgOwnedByNewUser();
      const user = await addMember(orgId, role);
      expect((await call("post", user.token, orgId, "", { name: "X" })).status).toBe(status);
    },
  );

  it("allows duplicate names, so a conflict cannot reveal a private workspace", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    await createWs(owner.token, orgId, "private", "Layoffs");
    await createWs(owner.token, orgId, "organization", "Layoffs");
  });
});

describe("who can see a workspace", () => {
  it("shows organization-wide ones to every member, and private ones only to people added", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    await createWs(owner.token, orgId, "organization", "Public");
    const secret = await createWs(owner.token, orgId, "private", "Secret");
    const outside = await addMember(orgId, "Developer");
    const inside = await addMember(orgId, "Viewer");
    expect((await call("put", owner.token, orgId, `/${secret}/members/${inside.userId}`)).status).toBe(204);

    expect(await namesSeenBy(outside.token, orgId)).toEqual(["Public"]);
    expect(await namesSeenBy(inside.token, orgId)).toEqual(["Public", "Secret"]);
    expect((await call("get", inside.token, orgId, `/${secret}`)).status).toBe(200);

    for (const path of [`/${secret}`, `/${secret}/members`]) {
      const res = await call("get", outside.token, orgId, path);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("WORKSPACE_NOT_FOUND");
    }
  });

  it("answers identically for a hidden, an unknown and a malformed id", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const secret = await createWs(owner.token, orgId, "private");
    const user = await addMember(orgId, "Member");
    const [hidden, unknown, malformed] = await Promise.all(
      [secret, crypto.randomUUID(), "nope"].map((id) => call("get", user.token, orgId, `/${id}`)),
    );
    expect(hidden!.status).toBe(404);
    expect(unknown!.body).toEqual(hidden!.body);
    expect(malformed!.body).toEqual(hidden!.body);
  });

  it("lets people with workspace.manage see private workspaces they were not added to", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    await createWs(owner.token, orgId, "private", "Secret");
    const admin = await addMember(orgId, "Admin");
    expect(await namesSeenBy(admin.token, orgId)).toEqual(["Secret"]);
  });

  it("needs workspace.read, even for organization-wide workspaces", async () => {
    const { orgId } = await orgOwnedByNewUser();
    const viewer = await addMember(orgId, "Viewer");
    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, await roleId(orgId, "Viewer")));
    expect((await call("get", viewer.token, orgId)).status).toBe(403);
  });
});

describe("losing access", () => {
  it("removing someone from a private workspace hides it at once", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const ws = await createWs(owner.token, orgId, "private");
    const user = await addMember(orgId, "Member");
    await call("put", owner.token, orgId, `/${ws}/members/${user.userId}`);
    expect((await call("get", user.token, orgId, `/${ws}`)).status).toBe(200);

    expect((await call("delete", owner.token, orgId, `/${ws}/members/${user.userId}`)).status).toBe(204);

    expect((await call("get", user.token, orgId, `/${ws}`)).status).toBe(404);
    expect((await call("delete", owner.token, orgId, `/${ws}/members/${user.userId}`)).status).toBe(404);
  });

  it("leaving the organization drops workspace access, and rejoining does not restore it", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const ws = await createWs(owner.token, orgId, "private");
    const user = await addMember(orgId, "Member");
    await call("put", owner.token, orgId, `/${ws}/members/${user.userId}`);

    const leave = await request(app)
      .delete(`/api/v1/organizations/${orgId}/members/${user.userId}`)
      .set("Authorization", `Bearer ${user.token}`);
    expect(leave.status).toBe(204);
    expect(
      await db
        .select()
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, ws), eq(workspaceMembers.userId, user.userId))),
    ).toEqual([]);

    await db
      .insert(organizationMembers)
      .values({ organizationId: orgId, userId: user.userId, roleId: await roleId(orgId, "Member") });
    expect((await call("get", user.token, orgId, `/${ws}`)).status).toBe(404);
  });

  it("making a workspace private hides it from people who were not added", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const ws = await createWs(owner.token, orgId, "organization");
    const user = await addMember(orgId, "Member");
    expect((await call("get", user.token, orgId, `/${ws}`)).status).toBe(200);

    await call("patch", owner.token, orgId, `/${ws}`, { visibility: "private" });

    expect((await call("get", user.token, orgId, `/${ws}`)).status).toBe(404);
  });
});

describe("managing a workspace", () => {
  it("renames, archives once, and restores", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const ws = await createWs(owner.token, orgId, "organization");
    const patch = async (body: object) =>
      (await call("patch", owner.token, orgId, `/${ws}`, body)).body.data.workspace;

    const archived = await patch({ name: "Old docs", archived: true });
    expect(archived).toMatchObject({ name: "Old docs", archivedAt: expect.any(String) });
    expect((await patch({ archived: true })).archivedAt).toBe(archived.archivedAt);
    expect(await patch({ archived: false })).toMatchObject({ name: "Old docs", archivedAt: null });
  });

  it("is refused without workspace.manage, even for a member of the workspace", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const ws = await createWs(owner.token, orgId, "private");
    const dev = await addMember(orgId, "Developer");
    const friend = await addMember(orgId, "Viewer");
    await call("put", owner.token, orgId, `/${ws}/members/${dev.userId}`);

    expect((await call("patch", dev.token, orgId, `/${ws}`, { visibility: "organization" })).status).toBe(403);
    expect((await call("put", dev.token, orgId, `/${ws}/members/${friend.userId}`)).status).toBe(403);
    expect((await call("delete", dev.token, orgId, `/${ws}/members/${owner.userId}`)).status).toBe(403);
    expect((await call("get", friend.token, orgId, `/${ws}`)).status).toBe(404);
  });

  it("adding someone twice is fine; adding an outsider or a malformed id is 404; bad bodies are 422", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const ws = await createWs(owner.token, orgId, "private");
    const user = await addMember(orgId, "Member");
    const stranger = await signedInUser();

    for (let i = 0; i < 2; i++) {
      expect((await call("put", owner.token, orgId, `/${ws}/members/${user.userId}`)).status).toBe(204);
    }
    for (const id of [stranger.userId, "nope"]) {
      const res = await call("put", owner.token, orgId, `/${ws}/members/${id}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("MEMBER_NOT_FOUND");
    }
    for (const body of [{}, { name: " " }, { visibility: "public" }]) {
      expect((await call("patch", owner.token, orgId, `/${ws}`, body)).status).toBe(422);
    }
  });
});

describe("tenant isolation", () => {
  it("does not let another organization's Owner reach a workspace by any route", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();
    const ws = await createWs(b.owner.token, b.orgId, "organization", "B docs");

    // through B's URL (not a member) and through their own (wrong organization)
    for (const orgId of [b.orgId, a.orgId]) {
      expect((await call("get", a.owner.token, orgId, `/${ws}`)).status).toBe(404);
      expect((await call("patch", a.owner.token, orgId, `/${ws}`, { name: "Hacked" })).status).toBe(404);
      expect((await call("put", a.owner.token, orgId, `/${ws}/members/${a.owner.userId}`)).status).toBe(404);
    }
    expect(await namesSeenBy(a.owner.token, a.orgId)).toEqual([]);
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, ws));
    expect(row!.name).toBe("B docs");
  });

  it("the database itself rejects a workspace member from another organization", async () => {
    const a = await orgOwnedByNewUser();
    const b = await orgOwnedByNewUser();
    const ws = await createWs(a.owner.token, a.orgId, "private");

    for (const organizationId of [a.orgId, b.orgId]) {
      const code = await expectPgError(() =>
        db.insert(workspaceMembers).values({ workspaceId: ws, organizationId, userId: b.owner.userId }),
      );
      expect(code).toBe("23503");
    }
  });
});
