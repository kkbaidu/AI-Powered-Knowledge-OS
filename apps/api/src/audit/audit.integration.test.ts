import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { asc, eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { auditEvents } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createOrganization } from "../organizations/organizations.service.js";
import { expectPgError, assertDatabaseReady, unique } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { tenantFixtures } from "../test/tenants.js";
import { recordAudit, verifyChain } from "./audit.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ storage: createMemoryStorage(), documentQueue: noopDocumentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

const auditUrl = (orgId: string) => `/api/v1/organizations/${orgId}/audit`;
const eventsOf = (chain: string) =>
  db.select().from(auditEvents).where(eq(auditEvents.chain, chain)).orderBy(asc(auditEvents.seq));

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("recording", () => {
  it("records a change with who made it, from where, and what it was", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Viewer");

    const res = await request(app)
      .patch(`/api/v1/organizations/${orgId}/members/${member.userId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .set("X-Request-Id", "audit-test-request-1")
      .send({ role: "Developer" });
    expect(res.status).toBe(200);

    const [created, changed] = await eventsOf(orgId);
    expect(created!.action).toBe("organization.created");
    expect(changed).toMatchObject({
      seq: 2,
      action: "member.role_changed",
      actorUserId: owner.userId,
      targetType: "user",
      targetId: member.userId,
      metadata: { role: { from: "Viewer", to: "Developer" } },
      requestId: "audit-test-request-1",
      prevHash: created!.hash,
    });
    expect(changed!.ip).toBeTruthy();

    // The list names both people: who made the change, and whose role it was.
    const listed = await request(app).get(auditUrl(orgId)).set("Authorization", `Bearer ${owner.token}`);
    expect(listed.body.data.events[0]).toMatchObject({
      actor: { id: owner.userId, email: owner.email },
      subject: { id: member.userId, email: member.email },
    });
  });

  it("saves nothing when the change itself fails: they share one transaction", async () => {
    const { owner } = await orgOwnedByNewUser();
    const slug = unique("taken");
    await createOrganization(db, owner.userId, { name: "First", slug });
    const before = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents);

    await expect(createOrganization(db, owner.userId, { name: "Second", slug })).rejects.toThrow();

    const after = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents);
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("numbers events without gaps when many are written at once", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        db.transaction((tx) =>
          recordAudit(tx, { organizationId: orgId, actorId: owner.userId, action: "workspace.updated", metadata: { i } }),
        ),
      ),
    );

    const events = await eventsOf(orgId);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(await verifyChain(db, orgId)).toEqual({ valid: true, events: 21 });
  });

  it("records sign-ins on the account, failed ones with nobody as the actor", async () => {
    const email = `${unique("audit")}@example.com`;
    const password = "correct horse battery staple";
    const registered = await request(app).post("/api/v1/auth/register").send({ email, password });
    const userId = registered.body.data.user.id as string;
    await db.execute(sql`update users set status = 'active' where id = ${userId}`); // as if confirmed

    await request(app).post("/api/v1/auth/login").send({ email, password: "wrong horse battery staple" }).expect(401);
    await request(app).post("/api/v1/auth/login").send({ email, password }).expect(200);

    const events = await eventsOf(`user:${userId}`);
    expect(events.map((e) => [e.action, e.actorUserId, e.metadata.reason])).toEqual([
      ["auth.sign_in_failed", null, "wrong_password"],
      ["auth.signed_in", userId, undefined],
    ]);
    await db.execute(sql`delete from users where id = ${userId}`);
  });
});

describe("append-only", () => {
  it("refuses to change or remove an event", async () => {
    const { orgId } = await orgOwnedByNewUser();

    expect(await expectPgError(() => db.update(auditEvents).set({ action: "x" }).where(eq(auditEvents.chain, orgId)))).toBe("42501");
    expect(await expectPgError(() => db.delete(auditEvents).where(eq(auditEvents.chain, orgId)))).toBe("42501");
    expect(await expectPgError(() => db.execute(sql`truncate audit_events`))).toBe("42501");
  });

  // Someone with the database owner's rights can switch the trigger off. The chain is what
  // shows they did. Everything below is rolled back, so no event really changes.
  it.each([
    ["edited", (chain: string) => sql`update audit_events set metadata = '{"role":{"from":"Viewer","to":"Owner"}}' where chain = ${chain} and seq = 2`],
    ["missing", (chain: string) => sql`delete from audit_events where chain = ${chain} and seq = 2`],
  ] as const)("detects an event that was %s behind the trigger's back", async (reason, statement) => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Viewer");
    for (const role of ["Developer", "Member"]) {
      await request(app)
        .patch(`/api/v1/organizations/${orgId}/members/${member.userId}`)
        .set("Authorization", `Bearer ${owner.token}`)
        .send({ role })
        .expect(200);
    }

    let check: Awaited<ReturnType<typeof verifyChain>> | undefined;
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`alter table audit_events disable trigger audit_events_no_update_or_delete`);
        await tx.execute(statement(orgId));
        check = await verifyChain(tx, orgId);
        tx.rollback(); // throws, which is how Drizzle rolls back
      })
      .catch(() => undefined);

    expect(check).toMatchObject({ valid: false, brokenAt: 2, reason });
    expect(await verifyChain(db, orgId)).toEqual({ valid: true, events: 3 });
  });
});

describe("GET audit", () => {
  it("needs audit.read: an Owner sees the log, a Member does not", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const member = await addMember(orgId, "Member");

    const asOwner = await request(app).get(auditUrl(orgId)).set("Authorization", `Bearer ${owner.token}`);
    const asMember = await request(app).get(auditUrl(orgId)).set("Authorization", `Bearer ${member.token}`);

    expect(asOwner.status).toBe(200);
    expect(asOwner.body.data.events[0]).toMatchObject({
      action: "organization.created",
      actor: { id: owner.userId, email: owner.email },
    });
    expect(asMember.status).toBe(403);
  });

  it("shows only this organization's events, newest first, a page at a time", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const other = await orgOwnedByNewUser();
    for (const name of ["A", "B", "C"]) {
      await request(app)
        .post(`/api/v1/organizations/${orgId}/workspaces`)
        .set("Authorization", `Bearer ${owner.token}`)
        .send({ name })
        .expect(201);
    }

    const page1 = await request(app).get(`${auditUrl(orgId)}?limit=2`).set("Authorization", `Bearer ${owner.token}`);
    const page2 = await request(app)
      .get(`${auditUrl(orgId)}?limit=2&before=${page1.body.data.nextBefore}`)
      .set("Authorization", `Bearer ${owner.token}`);

    const names = (r: typeof page1) => r.body.data.events.map((e: { metadata: { name: string } }) => e.metadata.name);
    expect(names(page1)).toEqual(["C", "B"]);
    expect(names(page2)).toEqual(["A", "Acme"]);
    expect(page2.body.data.nextBefore).toBe(1);
    expect(JSON.stringify([page1.body, page2.body])).not.toContain(other.orgId);
  });

  it("filters by an action or a group of actions, and rejects anything else", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    await request(app).post(`/api/v1/organizations/${orgId}/workspaces`).set("Authorization", `Bearer ${owner.token}`).send({ name: "W" });

    const get = (q: string) => request(app).get(`${auditUrl(orgId)}?${q}`).set("Authorization", `Bearer ${owner.token}`);
    const actions = (r: Awaited<ReturnType<typeof get>>) => r.body.data.events.map((e: { action: string }) => e.action);

    expect(actions(await get("action=workspace."))).toEqual(["workspace.created"]);
    expect(actions(await get("action=organization.created"))).toEqual(["organization.created"]);
    expect((await get("action=workspace%25")).status).toBe(422);
  });

  it("verifies the organization's chain", async () => {
    const { owner, orgId } = await orgOwnedByNewUser();
    const res = await request(app).get(`${auditUrl(orgId)}/verify`).set("Authorization", `Bearer ${owner.token}`);
    expect(res.body.data).toEqual({ valid: true, events: 1 });
  });
});
