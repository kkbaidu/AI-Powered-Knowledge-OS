import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { calendarConnections, dateExtractions } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { createSecretBox } from "../infra/secretBox.js";
import { assertDatabaseReady } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { createFakeCalendar } from "../test/calendar.js";
import { createFakeDateReader } from "../test/dateReader.js";
import { createFakeEmbeddings } from "../test/embeddings.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { runDueExtraction } from "./runDateExtraction.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const storage = createMemoryStorage();
const secrets = createSecretBox(randomBytes(32));
const { orgOwnedByNewUser, cleanup } = tenantFixtures(db);
const CONNECTOR = "/api/v1/connectors/google-calendar";

const TIMETABLE = "Monday 09:00-11:00 Organic Chemistry, Room B12\n\nCoursework due 26 February 2027.";
const reader = createFakeDateReader(() => ({
  term: { start: "2027-01-11", end: "2027-04-30" },
  events: [
    { title: "Organic Chemistry", weekday: "MON", startTime: "09:00", endTime: "11:00", location: "Room B12", passage: 1, quote: "Monday 09:00-11:00 Organic Chemistry, Room B12" },
    { title: "Coursework due", date: "2027-02-26", passage: 1, quote: "Coursework due 26 February 2027." },
  ],
}));

async function setup() {
  const fake = createFakeCalendar();
  fake.state.email = `${crypto.randomUUID()}@example.com`;
  const app = createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage,
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    appUrl: "http://app.test",
    calendar: { google: fake.google, secrets },
  });
  const { owner, orgId } = await orgOwnedByNewUser();
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Course", visibility: "organization" });
  const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, owner.userId, { name: "Timetable.md", content: Buffer.from(TIMETABLE) });
  await processDocument({ db, storage, embedder: createFakeEmbeddings() }, doc.id);
  const dates = `/api/v1/organizations/${orgId}/workspaces/${workspace.id}/documents/${doc.id}/dates`;
  const me = {
    get: (url: string) => request(app).get(url).set("Authorization", `Bearer ${owner.token}`),
    post: (url: string, body: object = {}) => request(app).post(url).set("Authorization", `Bearer ${owner.token}`).send(body),
    del: (url: string) => request(app).delete(url).set("Authorization", `Bearer ${owner.token}`),
  };
  const returnTo = { organizationId: orgId, workspaceId: workspace.id, documentId: doc.id };
  return { app, fake, owner, doc, dates, me, returnTo };
}

type Setup = Awaited<ReturnType<typeof setup>>;

// Starts connecting, then comes back from Google with `query`.
async function connect(s: Setup, query: Record<string, string> = {}) {
  const started = await s.me.post(`${CONNECTOR}/connect`, { returnTo: s.returnTo });
  const cookie = String(started.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
  const state = new URL(started.body.data.url).searchParams.get("state")!;
  const back = await request(s.app)
    .get(`${CONNECTOR}/callback?${new URLSearchParams({ code: "good-code", state, ...query })}`)
    .set("Cookie", cookie);
  return { started, back };
}

// A reading with both events approved.
async function approved(s: Setup) {
  await s.me.post(s.dates, { timeZone: "Europe/London" });
  while (await runDueExtraction({ db, reader, forUser: s.owner.userId }));
  const { events } = (await s.me.get(s.dates)).body.data as { events: { id: string; title: string }[] };
  await s.me.post(`${s.dates}/events/status`, { ids: events.map((e) => e.id), status: "approved" });
  return events;
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("connecting Google Calendar", () => {
  it("connects the person's own account and returns them to the dates they were adding", async () => {
    const s = await setup();
    expect((await s.me.get(CONNECTOR)).body.data).toEqual({ available: true, connection: null });

    const { started, back } = await connect(s);
    expect(started.headers["set-cookie"]?.[0]).toMatch(/HttpOnly.*SameSite=Lax|SameSite=Lax.*HttpOnly/);
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(
      `http://app.test/#calendar=connected&org=${s.returnTo.organizationId}&workspace=${s.returnTo.workspaceId}&document=${s.doc.id}`,
    );
    expect((await s.me.get(CONNECTOR)).body.data.connection).toMatchObject({ googleEmail: s.fake.state.email, status: "active" });
    // The token is sealed, never kept as Google sent it.
    const [row] = await db.select().from(calendarConnections).where(eq(calendarConnections.userId, s.owner.userId));
    expect(row!.refreshToken).not.toContain("refresh-");
  });

  it("refuses a return that isn't this browser's, and one without calendar access", async () => {
    const s = await setup();
    const started = await s.me.post(`${CONNECTOR}/connect`, {});
    const state = new URL(started.body.data.url).searchParams.get("state")!;
    const noCookie = await request(s.app).get(`${CONNECTOR}/callback?code=good-code&state=${state}`);
    expect(noCookie.headers.location).toBe("http://app.test/#calendar-error=failed");

    s.fake.state.scopes = ["openid", "email"]; // the person unticked Calendar
    const { back } = await connect(s);
    expect(back.headers.location).toMatch(/#calendar-error=calendar_not_granted/);
    expect(s.fake.revokedTokens).toEqual([`refresh-${s.fake.state.email}`]);
    expect((await s.me.get(CONNECTOR)).body.data.connection).toBeNull();
  });

  it("disconnects, telling Google to drop the token", async () => {
    const s = await setup();
    await connect(s);
    expect((await s.me.del(CONNECTOR)).status).toBe(204);
    expect((await s.me.get(CONNECTOR)).body.data.connection).toBeNull();
    expect(s.fake.revokedTokens).toEqual([`refresh-${s.fake.state.email}`]);
  });
});

describe("adding dates to Google Calendar", () => {
  it("asks to connect first", async () => {
    const s = await setup();
    await approved(s);
    expect((await s.me.post(`${s.dates}/google`)).body.error.code).toBe("CALENDAR_NOT_CONNECTED");
  });

  it("makes a calendar for the document, keeps it in step, and leaves the person's own events alone", async () => {
    const s = await setup();
    await connect(s);
    const events = await approved(s);

    const sent = await s.me.post(`${s.dates}/google`);
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ sent: 2, removed: 0, extraction: { googleCalendar: { account: s.fake.state.email, syncedAt: expect.any(String) } } });
    const [calendarId, calendar] = [...s.fake.calendars][0]!;
    expect(calendar).toMatchObject({ summary: "Timetable (Atlas)", timeZone: "Europe/London" });
    expect(s.fake.visible(calendarId).map((e) => e.summary).sort()).toEqual(["Coursework due", "Organic Chemistry"]);
    expect(s.fake.visible(calendarId).find((e) => e.summary === "Organic Chemistry")).toMatchObject({
      start: { dateTime: "2027-01-11T09:00:00", timeZone: "Europe/London" },
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270430T225959Z"],
    });

    // The person adds their own event to that calendar; then unticks the lecture and sends again.
    calendar.events.set("mine", { id: "mine", summary: "Study group", description: "", start: { date: "2027-02-01" }, end: { date: "2027-02-02" }, status: "confirmed" });
    await s.me.post(`${s.dates}/events/status`, { ids: [events.find((e) => e.title === "Organic Chemistry")!.id], status: "proposed" });
    const again = await s.me.post(`${s.dates}/google`);
    expect(again.body.data).toMatchObject({ sent: 1, removed: 1 });
    expect(s.fake.calendars.size).toBe(1); // the same calendar, not a second
    expect(s.fake.visible(calendarId).map((e) => e.summary).sort()).toEqual(["Coursework due", "Study group"]);

    // Ticked again: the deleted event comes back under the same id.
    await s.me.post(`${s.dates}/events/status`, { ids: events.map((e) => e.id), status: "approved" });
    await s.me.post(`${s.dates}/google`);
    expect(s.fake.visible(calendarId)).toHaveLength(3);
  });

  it("makes a new calendar when the old one was deleted in Google", async () => {
    const s = await setup();
    await connect(s);
    await approved(s);
    await s.me.post(`${s.dates}/google`);
    s.fake.calendars.clear();
    await s.me.post(`${s.dates}/google`);
    expect(s.fake.calendars.size).toBe(1);
    expect(s.fake.calls.filter((c) => c.startsWith("create"))).toHaveLength(2);
  });

  it("asks to reconnect when Google stops accepting the token", async () => {
    const s = await setup();
    await connect(s);
    await approved(s);
    s.fake.state.revoked = true;
    expect((await s.me.post(`${s.dates}/google`)).body.error.code).toBe("CALENDAR_ACCESS_REVOKED");
    expect((await s.me.get(CONNECTOR)).body.data.connection.status).toBe("needs_reconnect");
    expect((await s.me.post(`${s.dates}/google`)).body.error.code).toBe("CALENDAR_ACCESS_REVOKED");
  });

  it("names a turned-off Calendar API, and lets the next send through after a failure", async () => {
    const s = await setup();
    await connect(s);
    await approved(s);
    s.fake.state.apiDisabled = true;
    const res = await s.me.post(`${s.dates}/google`);
    expect([res.status, res.body.error.code]).toEqual([503, "CALENDAR_API_DISABLED"]);
    s.fake.state.apiDisabled = false;
    expect((await s.me.post(`${s.dates}/google`)).status).toBe(200);
  });

  it("refuses a second send while one runs", async () => {
    const s = await setup();
    await connect(s);
    await approved(s);
    await db.update(dateExtractions).set({ googleSyncStartedAt: new Date() }).where(eq(dateExtractions.userId, s.owner.userId));
    expect((await s.me.post(`${s.dates}/google`)).body.error.code).toBe("CALENDAR_SEND_RUNNING");
  });
});
