import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { calendarConnections, driveConnections, users } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { REFRESH_TOKEN_CONTEXT as CALENDAR_TOKEN } from "../dates/googleSync.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createSecretBox } from "../infra/secretBox.js";
import { testAuthConfig } from "../test/auth.js";
import { createFakeCalendar } from "../test/calendar.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createFakeDrive } from "../test/drive.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { REFRESH_TOKEN_CONTEXT as DRIVE_TOKEN } from "./driveSync.js";

// Ending Google access (ADR-059): Google's revoke stops every connection made with the
// account, so it happens when the last one goes, whichever kind that is.
const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const secrets = createSecretBox(randomBytes(32));
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

async function setup() {
  const drive = createFakeDrive();
  const calendar = createFakeCalendar();
  const app = createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage: createMemoryStorage(),
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    appUrl: "http://app.test",
    drive: { google: drive.drive, secrets },
    calendar: { google: calendar.google, secrets },
  });
  const { owner, orgId } = await orgOwnedByNewUser("Grants");
  const member = await addMember(orgId, "Admin");
  const googleEmail = `${crypto.randomUUID()}@example.com`;

  const addDrive = async (connectedBy: string) => {
    const ws = await createWorkspace(db, orgId, owner.userId, { name: "Files", visibility: "organization" });
    await db.insert(driveConnections).values({
      organizationId: orgId,
      workspaceId: ws.id,
      connectedBy,
      googleEmail,
      refreshToken: secrets.seal("drive-refresh", DRIVE_TOKEN),
      folderId: "folder",
      status: "active",
    });
    return ws.id;
  };
  const addCalendar = (userId: string) =>
    db.insert(calendarConnections).values({ userId, googleEmail, refreshToken: secrets.seal("calendar-refresh", CALENDAR_TOKEN) });
  const send = (user: { token: string }, path: string, body: object = {}) =>
    request(app).delete(`/api/v1${path}`).set("Authorization", `Bearer ${user.token}`).send(body);
  return {
    orgId,
    owner,
    member,
    drive,
    calendar,
    addDrive,
    addCalendar,
    driveRow: async (workspaceId: string) => (await db.select().from(driveConnections).where(eq(driveConnections.workspaceId, workspaceId)))[0],
    disconnectDrive: (user: { token: string }, workspaceId: string) => send(user, `/organizations/${orgId}/workspaces/${workspaceId}/drive`),
    disconnectCalendar: (user: { token: string }) => send(user, "/connectors/google-calendar"),
    deleteOrganization: (user: { token: string }) => send(user, `/organizations/${orgId}`, { name: "Grants" }),
    deleteAccount: (user: { token: string; email: string }) => send(user, "/auth/me", { email: user.email }),
  };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("disconnecting with one Google account used for both", () => {
  it("keeps the grant when Calendar goes while Drive still uses it, then ends it with Drive", async () => {
    const s = await setup();
    const ws = await s.addDrive(s.owner.userId);
    await s.addCalendar(s.owner.userId);
    expect((await s.disconnectCalendar(s.owner)).status).toBe(204);
    expect(s.calendar.revokedTokens).toEqual([]);
    expect((await s.disconnectDrive(s.owner, ws)).status).toBe(204);
    expect(s.drive.revokedTokens).toEqual(["drive-refresh"]);
  });

  it("keeps the grant when Drive goes while Calendar still uses it, then ends it with Calendar", async () => {
    const s = await setup();
    const ws = await s.addDrive(s.owner.userId);
    await s.addCalendar(s.owner.userId);
    expect((await s.disconnectDrive(s.owner, ws)).status).toBe(204);
    expect(s.drive.revokedTokens).toEqual([]);
    expect((await s.disconnectCalendar(s.owner)).status).toBe(204);
    expect(s.calendar.revokedTokens).toEqual(["calendar-refresh"]);
  });

  it("keeps the grant when an organization goes while Calendar still uses it", async () => {
    const s = await setup();
    await s.addDrive(s.owner.userId);
    await s.addCalendar(s.owner.userId);
    expect((await s.deleteOrganization(s.owner)).status).toBe(204);
    expect(s.drive.revokedTokens).toEqual([]);
  });
});

describe("deleting an account", () => {
  it("revokes its Calendar and Drive access, and empties the Drive token it leaves behind", async () => {
    const s = await setup();
    const ws = await s.addDrive(s.member.userId);
    await s.addCalendar(s.member.userId);
    expect((await s.deleteAccount(s.member)).status).toBe(204);

    expect(s.calendar.revokedTokens).toEqual(["calendar-refresh"]);
    expect(s.drive.revokedTokens).toEqual(["drive-refresh"]);
    // The workspace keeps the connection, and its documents, until someone decides.
    expect(await s.driveRow(ws)).toMatchObject({ connectedBy: null, refreshToken: "", status: "needs_reconnect", lastError: "connector_not_allowed" });
  });

  it("leaves the grant alone while a colleague's connection uses the same Google account", async () => {
    const s = await setup();
    await s.addDrive(s.member.userId);
    const theirs = await s.addDrive(s.owner.userId);
    await s.addCalendar(s.member.userId);
    expect((await s.deleteAccount(s.member)).status).toBe(204);
    expect([...s.calendar.revokedTokens, ...s.drive.revokedTokens]).toEqual([]);
    expect(await s.driveRow(theirs)).toMatchObject({ status: "active", connectedBy: s.owner.userId });

    // The emptied connection doesn't count as a use: the colleague's was the last.
    expect((await s.disconnectDrive(s.owner, theirs)).status).toBe(204);
    expect(s.drive.revokedTokens).toEqual(["drive-refresh"]);
  });

  it("still deletes the account when Google can't be reached", async () => {
    const s = await setup();
    await s.addCalendar(s.member.userId);
    s.calendar.google.revoke = async () => {
      throw new Error("network down");
    };
    expect((await s.deleteAccount(s.member)).status).toBe(204);
    expect(await db.select().from(users).where(eq(users.id, s.member.userId))).toEqual([]);
  });

  it("touches nothing when the deletion is refused", async () => {
    const s = await setup();
    const ws = await s.addDrive(s.owner.userId);
    await s.addCalendar(s.owner.userId);
    expect((await s.deleteAccount(s.owner)).status).toBe(409); // owns the organization
    expect([...s.calendar.revokedTokens, ...s.drive.revokedTokens]).toEqual([]);
    expect(await s.driveRow(ws)).toMatchObject({ status: "active", connectedBy: s.owner.userId });
  });
});
