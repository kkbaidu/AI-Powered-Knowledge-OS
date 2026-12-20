import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { auditEvents, documents, driveConnections, organizationMembers } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createSecretBox } from "../infra/secretBox.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createFakeDrive } from "../test/drive.js";
import { pptx, xlsx } from "../test/files.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { claimDueConnection, findConnection, finishSync } from "./driveConnections.js";
import { syncConnection } from "./driveSync.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const secrets = createSecretBox(randomBytes(32));
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const { orgOwnedByNewUser, addMember, roleId, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const DOCX = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), randomBytes(64)]);

function appWith(fake: ReturnType<typeof createFakeDrive>) {
  return createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage,
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    appUrl: "http://app.test",
    drive: { google: fake.drive, secrets },
  });
}

async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Policies", visibility: "organization" });
  const fake = createFakeDrive();
  fake.state.email = `${crypto.randomUUID()}@example.com`; // one Google account per test
  fake.addFolder("policies", "Company policies");
  const app = appWith(fake);
  const base = `/api/v1/organizations/${orgId}/workspaces/${workspace.id}/drive`;
  return { owner, orgId, workspace, fake, app, base };
}

// Starts connecting as `token`, then comes back from Google with `query`.
async function connect(app: ReturnType<typeof appWith>, token: string, base: string, query: Record<string, string> = {}) {
  const started = await request(app).post(`${base}/connect`).set(as(token));
  const cookie = String(started.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
  const state = new URL(started.body.data.url).searchParams.get("state")!;
  const back = await request(app)
    .get(`/api/v1/connectors/google-drive/callback?${new URLSearchParams({ code: "good-code", state, ...query })}`)
    .set("Cookie", cookie);
  return { started, back };
}

async function connectToFolder(s: Awaited<ReturnType<typeof setup>>) {
  await connect(s.app, s.owner.token, s.base);
  await request(s.app).put(`${s.base}/folder`).set(as(s.owner.token)).send({ folderId: "policies" });
}

// What the worker does for one due folder.
async function runSync(s: Awaited<ReturnType<typeof setup>>) {
  await db.update(driveConnections).set({ syncRequestedAt: new Date() }).where(eq(driveConnections.workspaceId, s.workspace.id));
  let claimed = await claimDueConnection(db);
  // Other tests' folders may be due too: finish those untouched until ours comes up.
  while (claimed && claimed.workspaceId !== s.workspace.id) {
    await finishSync(db, claimed, { error: null, synced: true });
    claimed = await claimDueConnection(db);
  }
  return syncConnection({ db, storage, documentQueue: noopDocumentQueue, drive: s.fake.drive, secrets }, claimed!);
}

const docsIn = (workspaceId: string) =>
  db.select().from(documents).where(eq(documents.workspaceId, workspaceId)).orderBy(documents.name);

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("connecting a Google Drive folder", () => {
  it("goes to Google and back, keeps the token sealed, then lets the person pick a folder", async () => {
    const s = await setup();
    expect((await request(s.app).get(s.base).set(as(s.owner.token))).body.data).toEqual({ available: true, connection: null });

    const { started, back } = await connect(s.app, s.owner.token, s.base);
    expect(started.body.data.url).toContain("https://accounts.example/auth");
    expect(started.headers["set-cookie"]?.[0]).toMatch(/HttpOnly/);
    expect(started.headers["set-cookie"]?.[0]).toMatch(/SameSite=Lax/);
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(`http://app.test/#drive=connected&workspace=${s.workspace.id}`);

    const [row] = await db.select().from(driveConnections).where(eq(driveConnections.workspaceId, s.workspace.id));
    expect(row!.refreshToken).not.toContain("refresh-token");
    expect(row).toMatchObject({ status: "choosing_folder", googleEmail: s.fake.state.email, connectedBy: s.owner.userId });

    const top = await request(s.app).get(`${s.base}/folders`).set(as(s.owner.token));
    expect(top.body.data).toEqual({
      folder: { id: "root", name: "My Drive" },
      folders: [{ id: "policies", name: "Company policies" }],
      sharedDrives: [{ id: "shared-1", name: "Team drive" }],
    });

    // A folder, never the whole of My Drive.
    expect((await request(s.app).put(`${s.base}/folder`).set(as(s.owner.token)).send({ folderId: "root" })).status).toBe(422);
    const chosen = await request(s.app).put(`${s.base}/folder`).set(as(s.owner.token)).send({ folderId: "policies" });
    expect(chosen.body.data.connection).toMatchObject({ status: "active", folder: { id: "policies", name: "Company policies" }, syncing: true });
    const actions = (await db.select().from(auditEvents).where(eq(auditEvents.organizationId, s.orgId))).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["drive.connected", "drive.folder_chosen"]));
  });

  it("refuses a return that isn't this browser's, a cancel, or a consent without Drive", async () => {
    const s = await setup();
    const started = await request(s.app).post(`${s.base}/connect`).set(as(s.owner.token));
    const state = new URL(started.body.data.url).searchParams.get("state")!;
    const callback = "/api/v1/connectors/google-drive/callback";

    // No cookie: someone else's link opened in this browser.
    const noCookie = await request(s.app).get(`${callback}?code=good-code&state=${state}`);
    expect(noCookie.headers.location).toBe("http://app.test/#drive-error=failed");
    // A cookie from another attempt.
    const cookie = String(started.headers["set-cookie"]?.[0]).split(";")[0]!;
    const wrongState = await request(s.app).get(`${callback}?code=good-code&state=other`).set("Cookie", cookie);
    expect(wrongState.headers.location).toContain("drive-error=failed");
    // A forged cookie fails to open.
    const forged = await request(s.app).get(`${callback}?code=good-code&state=${state}`).set("Cookie", "oauth_drive=v1.AAAA.BBBB.CCCC");
    expect(forged.headers.location).toBe("http://app.test/#drive-error=failed");
    expect((await connect(s.app, s.owner.token, s.base, { error: "access_denied" })).back.headers.location).toContain("drive-error=cancelled");

    s.fake.state.scopes = ["openid", "email"];
    expect((await connect(s.app, s.owner.token, s.base)).back.headers.location).toContain("drive-error=drive_not_granted");
    expect(await findConnection(db, s.workspace.id)).toBeNull();
  });

  it("is for people who may manage integrations", async () => {
    const s = await setup();
    const member = await addMember(s.orgId, "Member");
    const developer = await addMember(s.orgId, "Developer");
    expect((await request(s.app).get(s.base).set(as(member.token))).status).toBe(403);
    expect((await request(s.app).post(`${s.base}/connect`).set(as(developer.token))).status).toBe(403);
  });

  it("says when the server has no Drive set up", async () => {
    const s = await setup();
    const bare = createApp({ auth: testAuthConfig, pgPool: pool, redis, storage, documentQueue: noopDocumentQueue, rateLimiter: noopRateLimiter });
    expect((await request(bare).get(s.base).set(as(s.owner.token))).body.data).toEqual({ available: false, connection: null });
    expect((await request(bare).post(`${s.base}/connect`).set(as(s.owner.token))).body.error.code).toBe("CONNECTOR_UNAVAILABLE");
  });
});

describe("when Drive fails", () => {
  it("tells a missing folder apart from a Drive API that is turned off", async () => {
    const s = await setup();
    await connect(s.app, s.owner.token, s.base);

    const missing = await request(s.app).get(`${s.base}/folders?parent=gone`).set(as(s.owner.token));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("DRIVE_FOLDER_NOT_FOUND");

    s.fake.state.apiDisabled = true;
    const off = await request(s.app).get(`${s.base}/folders`).set(as(s.owner.token));
    expect(off.status).toBe(503);
    expect(off.body.error).toMatchObject({ code: "DRIVE_API_DISABLED", message: expect.stringMatching(/Google Drive API is turned off/) });
    const choose = await request(s.app).put(`${s.base}/folder`).set(as(s.owner.token)).send({ folderId: "policies" });
    expect(choose.body.error.code).toBe("DRIVE_API_DISABLED");
  });

  // The page relies on both halves: the code tells it to load the connection again, and by
  // then the connection has to say it needs reconnecting.
  it("marks the connection as ended when Google refuses the token while browsing folders", async () => {
    const s = await setup();
    await connectToFolder(s);
    s.fake.state.revoked = true;

    const browse = await request(s.app).get(`${s.base}/folders`).set(as(s.owner.token));
    expect(browse.body.error.code).toBe("DRIVE_ACCESS_REVOKED");
    const { connection } = (await request(s.app).get(s.base).set(as(s.owner.token))).body.data;
    expect(connection).toMatchObject({ status: "needs_reconnect", lastError: "access_revoked", folder: { id: "policies" } });

    const sync = await request(s.app).post(`${s.base}/sync`).set(as(s.owner.token));
    expect(sync.body.error.code).toBe("DRIVE_NOT_ACTIVE");
  });
});

describe("syncing a folder", () => {
  it("brings files in, through subfolders, and leaves out what it can't read", async () => {
    const s = await setup();
    s.fake.addFolder("hr", "HR", "policies");
    s.fake.putFile("refunds", "refunds.txt", "Refunds take five days.", "policies");
    s.fake.putFile("leave", "Leave policy", DOCX, "hr", "application/vnd.google-apps.document");
    s.fake.putFile("deck", "Onboarding", pptx({ title: "Welcome" }), "hr", "application/vnd.google-apps.presentation");
    s.fake.putFile("prices", "Prices", xlsx([{ name: "Data", rows: [["Item", "Cost"], ["Tea", 3]] }]), "hr", "application/vnd.google-apps.spreadsheet");
    s.fake.putFile("logo", "logo.png", "png", "policies", "image/png");
    await connectToFolder(s);

    const result = await runSync(s);

    expect(result).toMatchObject({ added: 4, skipped: 1, error: null });
    const docs = await docsIn(s.workspace.id);
    expect(docs.map((d) => [d.name, d.origin, d.uploadedBy])).toEqual([
      ["Leave policy.docx", "google_drive", s.owner.userId],
      ["Onboarding.pptx", "google_drive", s.owner.userId],
      ["Prices.xlsx", "google_drive", s.owner.userId],
      ["refunds.txt", "google_drive", s.owner.userId],
    ]);
    const { body } = await request(s.app).get(s.base).set(as(s.owner.token));
    expect(body.data.connection).toMatchObject({
      status: "active",
      syncing: false,
      lastError: null,
      files: { synced: 4, skipped: 1, skippedFiles: [{ name: "logo.png", reason: "unsupported_type" }] },
    });
    expect(body.data.connection.lastSyncedAt).not.toBeNull();
  });

  it("keeps the workspace in step: changed files replaced, renames in place, removed files gone", async () => {
    const s = await setup();
    s.fake.putFile("a", "a.txt", "First version.", "policies");
    s.fake.putFile("b", "b.txt", "Bee.", "policies");
    s.fake.putFile("c", "c.txt", "Sea.", "policies");
    await connectToFolder(s);
    await runSync(s);
    const before = await docsIn(s.workspace.id);
    const [a, b] = before;

    s.fake.putFile("a", "a.txt", "Second version.", "policies");
    s.fake.rename("b", "bee.txt");
    s.fake.removeFile("c");
    s.fake.downloads.length = 0;
    const result = await runSync(s);

    expect(result).toMatchObject({ added: 0, updated: 1, renamed: 1, removed: 1 });
    expect(s.fake.downloads).toEqual(["a"]); // unchanged and renamed files are not downloaded
    const after = await docsIn(s.workspace.id);
    expect(after.map((d) => d.name)).toEqual(["a.txt", "bee.txt"]);
    expect(after.find((d) => d.name === "a.txt")!.id).not.toBe(a!.id); // a new document for new content
    expect(after.find((d) => d.name === "bee.txt")!.id).toBe(b!.id); // the same document, renamed
  });

  it("keeps a file it couldn't download, and tries it again next time", async () => {
    const s = await setup();
    s.fake.putFile("a", "a.txt", "Alpha.", "policies");
    s.fake.state.failDownloads.add("a");
    await connectToFolder(s);
    expect(await runSync(s)).toMatchObject({ added: 0, skipped: 1 });

    s.fake.state.failDownloads.clear();
    expect(await runSync(s)).toMatchObject({ added: 1 });
    expect((await docsIn(s.workspace.id)).map((d) => d.name)).toEqual(["a.txt"]);
  });

  it("won't let a synced document be deleted here: it lives in Drive", async () => {
    const s = await setup();
    s.fake.putFile("a", "a.txt", "Alpha.", "policies");
    await connectToFolder(s);
    await runSync(s);
    const [doc] = await docsIn(s.workspace.id);
    const res = await request(s.app)
      .delete(`/api/v1/organizations/${s.orgId}/workspaces/${s.workspace.id}/documents/${doc!.id}`)
      .set(as(s.owner.token));
    expect(res.body.error.code).toBe("DOCUMENT_SYNCED");
  });

  it("stops and asks to reconnect when Google refuses the token, and resumes after reconnecting", async () => {
    const s = await setup();
    s.fake.putFile("a", "a.txt", "Alpha.", "policies");
    await connectToFolder(s);
    s.fake.state.revoked = true;
    expect((await runSync(s)).error).toBe("access_revoked");
    expect(await findConnection(db, s.workspace.id)).toMatchObject({ status: "needs_reconnect", lastError: "access_revoked" });

    s.fake.state.revoked = false;
    await connect(s.app, s.owner.token, s.base);
    expect(await findConnection(db, s.workspace.id)).toMatchObject({ status: "active", folderId: "policies", lastError: null });
    expect(await runSync(s)).toMatchObject({ added: 1 });
  });

  it("stops when the person who connected it may no longer manage integrations", async () => {
    const s = await setup();
    const admin = await addMember(s.orgId, "Admin");
    await connect(s.app, admin.token, s.base);
    await request(s.app).put(`${s.base}/folder`).set(as(admin.token)).send({ folderId: "policies" });
    await db
      .update(organizationMembers)
      .set({ roleId: await roleId(s.orgId, "Member") })
      .where(and(eq(organizationMembers.organizationId, s.orgId), eq(organizationMembers.userId, admin.userId)));

    expect((await runSync(s)).error).toBe("connector_not_allowed");
    expect(await findConnection(db, s.workspace.id)).toMatchObject({ status: "needs_reconnect" });
  });

  it("gives each due folder to one worker at a time", async () => {
    const s = await setup();
    await connectToFolder(s);
    let first = await claimDueConnection(db);
    while (first && first.workspaceId !== s.workspace.id) {
      await finishSync(db, first, { error: null, synced: true });
      first = await claimDueConnection(db);
    }
    expect(first).not.toBeNull();
    // Claimed: nobody else gets it until it finishes or its lease runs out.
    let again = await claimDueConnection(db);
    while (again && again.workspaceId !== s.workspace.id) {
      await finishSync(db, again, { error: null, synced: true });
      again = await claimDueConnection(db);
    }
    expect(again).toBeNull();
    await finishSync(db, first!, { error: null, synced: true });
    expect(await findConnection(db, s.workspace.id)).toMatchObject({ syncStartedAt: null, syncRequestedAt: null });
  });
});

describe("disconnecting", () => {
  it("removes the folder's documents and the connection, and revokes the token", async () => {
    const s = await setup();
    s.fake.putFile("a", "a.txt", "Alpha.", "policies");
    await connectToFolder(s);
    await runSync(s);

    expect((await request(s.app).delete(s.base).set(as(s.owner.token))).status).toBe(204);
    expect(await docsIn(s.workspace.id)).toEqual([]);
    expect(await findConnection(db, s.workspace.id)).toBeNull();
    await expect.poll(() => s.fake.revokedTokens).toEqual(["refresh-token"]);
  });

  it("leaves the token alone while the same Google account serves another workspace", async () => {
    const s = await setup();
    const other = await createWorkspace(db, s.orgId, s.owner.userId, { name: "Other", visibility: "organization" });
    const otherBase = `/api/v1/organizations/${s.orgId}/workspaces/${other.id}/drive`;
    await connect(s.app, s.owner.token, s.base);
    await connect(s.app, s.owner.token, otherBase);

    await request(s.app).delete(s.base).set(as(s.owner.token));
    expect(s.fake.revokedTokens).toEqual([]);
    expect(await findConnection(db, other.id)).not.toBeNull();
  });
});
