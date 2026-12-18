import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { calendarConnections, driveConnections } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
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

// The trip to Google and back (ADR-066), through the real routes. Drive and Calendar must
// refuse the same things.
const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const secrets = createSecretBox(randomBytes(32));
const { orgOwnedByNewUser, cleanup } = tenantFixtures(db);

type Kind = "drive" | "calendar";
const PATH = { drive: "/api/v1/connectors/google-drive/callback", calendar: "/api/v1/connectors/google-calendar/callback" };

async function setup(configured = true) {
  const { owner, orgId } = await orgOwnedByNewUser();
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Policies", visibility: "organization" });
  const drive = createFakeDrive();
  const calendar = createFakeCalendar();
  drive.state.email = calendar.state.email = `${crypto.randomUUID()}@example.com`;
  const app = createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage: createMemoryStorage(),
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    appUrl: "http://app.test",
    ...(configured ? { drive: { google: drive.drive, secrets }, calendar: { google: calendar.google, secrets } } : {}),
  });
  const start = async (kind: Kind) => {
    const url = kind === "drive" ? `/api/v1/organizations/${orgId}/workspaces/${workspace.id}/drive/connect` : "/api/v1/connectors/google-calendar/connect";
    const body = kind === "drive" ? {} : { returnTo: { organizationId: orgId, workspaceId: workspace.id, documentId: crypto.randomUUID() } };
    const res = await request(app).post(url).set("Authorization", `Bearer ${owner.token}`).send(body);
    const header = String(res.headers["set-cookie"]?.[0]);
    return { header, cookie: header.split(";")[0]!, state: new URL(res.body.data.url as string).searchParams.get("state")! };
  };
  const comeBack = (kind: Kind, query: Record<string, string>, cookie = "") =>
    request(app).get(`${PATH[kind]}?${new URLSearchParams(query)}`).set("Cookie", cookie);
  const saved = async (kind: Kind) =>
    kind === "drive"
      ? db.select().from(driveConnections).where(eq(driveConnections.workspaceId, workspace.id))
      : db.select().from(calendarConnections).where(eq(calendarConnections.userId, owner.userId));
  return { workspace, fake: { drive, calendar }, start, comeBack, saved };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe.each<{ kind: Kind; other: Kind }>([
  { kind: "drive", other: "calendar" },
  { kind: "calendar", other: "drive" },
])("coming back from Google for $kind", ({ kind, other }) => {
  it("keeps the attempt in a sealed cookie for this callback only, used once", async () => {
    const s = await setup();
    const { header, cookie, state } = await s.start(kind);
    expect(header).toContain(`Path=${PATH[kind]};`);
    expect(header).toContain("Max-Age=600;");
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(decodeURIComponent(header)).not.toContain(state);

    const back = await s.comeBack(kind, { code: "good-code", state }, cookie);
    expect(back.status).toBe(303);
    expect(back.headers.location).toContain(`#${kind}=connected`);
    expect(back.headers.location).toContain(`workspace=${s.workspace.id}`);
    expect(String(back.headers["set-cookie"]?.[0])).toMatch(/=;.*Expires=Thu, 01 Jan 1970/);
    expect(await s.saved(kind)).toHaveLength(1);
  });

  it("refuses a return that this browser didn't start", async () => {
    const s = await setup();
    const { cookie, state } = await s.start(kind);
    const theirs = await s.start(other);
    const query = { code: "good-code", state };
    const value = (c: string) => c.slice(c.indexOf("=") + 1);
    const tries: [string, Record<string, string>, string][] = [
      ["no cookie", query, ""],
      ["another attempt's state", { code: "good-code", state: "other" }, cookie],
      ["no state", { code: "good-code" }, cookie],
      ["no code", { state }, cookie],
      ["a forged cookie", query, `oauth_${kind}=v1.AAAA.BBBB.CCCC`],
      ["the other connector's cookie", { code: "good-code", state: theirs.state }, `oauth_${kind}=${value(theirs.cookie)}`],
    ];
    for (const [what, q, c] of tries) {
      expect((await s.comeBack(kind, q, c)).headers.location, what).toContain(`#${kind}-error=failed`);
    }
    expect(await s.saved(kind)).toEqual([]);
  });

  it("says what went wrong, and returns the person to where they were", async () => {
    const s = await setup();
    const { cookie, state } = await s.start(kind);
    const cancelled = await s.comeBack(kind, { error: "access_denied", state }, cookie);
    expect(cancelled.headers.location).toContain(`#${kind}-error=cancelled`);
    expect(cancelled.headers.location).toContain(`workspace=${s.workspace.id}`);
    expect((await s.comeBack(kind, { code: "bad-code", state }, cookie)).headers.location).toContain(`#${kind}-error=failed`);
    expect(await s.saved(kind)).toEqual([]);
  });

  it("gives the token back when the permission it needs was unticked", async () => {
    const s = await setup();
    s.fake[kind].state.scopes = ["openid", "email"];
    const { cookie, state } = await s.start(kind);
    expect((await s.comeBack(kind, { code: "good-code", state }, cookie)).headers.location).toContain(`#${kind}-error=${kind}_not_granted`);
    expect(s.fake[kind].revokedTokens).toHaveLength(1);
    expect(await s.saved(kind)).toEqual([]);
  });

  it("says so when the server isn't set up for it", async () => {
    const s = await setup(false);
    expect((await s.comeBack(kind, { code: "good-code", state: "s" })).headers.location).toBe(`http://app.test/#${kind}-error=unavailable`);
  });
});
