import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import type { DocumentQueue } from "../infra/documentQueue.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { dateExtractions, documents, proposedEvents } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { assertDatabaseReady } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { createFakeDateReader } from "../test/dateReader.js";
import { createFakeEmbeddings } from "../test/embeddings.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { claimDueExtraction, saveReading } from "./dates.repository.js";
import { TooLongError } from "./readDates.js";
import { runDueExtraction } from "./runDateExtraction.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const storage = createMemoryStorage();
const documentQueue = { add: vi.fn<DocumentQueue["add"]>(async () => undefined) };
const app = createApp({ documentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis, storage });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const embedder = createFakeEmbeddings();

const TIMETABLE = [
  "# Semester 2 timetable",
  "Teaching runs from 11 January to 30 April 2027.",
  "Monday 09:00-11:00 Organic Chemistry, Room B12",
  "Coursework due 26 February 2027.",
].join("\n\n");

// The model's reading of TIMETABLE, plus one event it made up.
const reader = () =>
  createFakeDateReader(() => ({
    term: { start: "2027-01-11", end: "2027-04-30" },
    events: [
      { title: "Organic Chemistry", weekday: "MON", startTime: "09:00", endTime: "11:00", location: "Room B12", passage: 1, quote: "Monday 09:00-11:00 Organic Chemistry, Room B12" },
      { title: "Coursework due", date: "2027-02-26", passage: 1, quote: "Coursework due 26 February 2027." },
      { title: "Field trip", date: "2027-03-10", passage: 1, quote: "Field trip on 10 March" },
    ],
  }));

async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  testUsers.push(owner.userId);
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Course", visibility: "organization" });
  const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, owner.userId, { name: "Timetable.md", content: Buffer.from(TIMETABLE) });
  await processDocument({ db, storage, embedder }, doc.id);
  const base = `/api/v1/organizations/${orgId}/workspaces/${workspace.id}/documents/${doc.id}/dates`;
  return { owner, orgId, workspace, doc, base };
}

const as = (token: string) => ({
  get: (url: string) => request(app).get(url).set("Authorization", `Bearer ${token}`),
  post: (url: string, body: object) => request(app).post(url).set("Authorization", `Bearer ${token}`).send(body),
  put: (url: string, body: object) => request(app).put(url).set("Authorization", `Bearer ${token}`).send(body),
  patch: (url: string, body: object) => request(app).patch(url).set("Authorization", `Bearer ${token}`).send(body),
});

// Runs the worker's job until nothing is due, as the worker would: only for this test's
// people, so readings anyone else has in the database are left alone.
const testUsers: string[] = [];
async function work<R extends Parameters<typeof runDueExtraction>[0]["reader"]>(dateReader: R = reader() as unknown as R): Promise<R> {
  for (const forUser of testUsers) while (await runDueExtraction({ db, reader: dateReader, forUser }));
  return dateReader;
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("reading dates from a document", () => {
  it("queues a reading, and the worker turns it into events that quote the document", async () => {
    const { owner, base } = await setup();
    const me = as(owner.token);
    expect((await me.get(base)).body.data).toEqual({ extraction: null, events: [] });

    const asked = await me.post(base, { timeZone: "Africa/Accra" });
    expect(asked.status).toBe(202);
    expect(asked.body.data.extraction).toMatchObject({ status: "queued", timeZone: "Africa/Accra" });

    const used = await work(reader());
    expect(used.calls).toEqual([[1]]);
    const { extraction, events } = (await me.get(base)).body.data;
    expect(extraction).toMatchObject({ status: "ready", termStart: "2027-01-11", termEnd: "2027-04-30", dropped: 1, failureReason: null });
    expect(events).toEqual([
      expect.objectContaining({ title: "Organic Chemistry", date: null, weekday: 1, repeatsWeekly: true, startTime: "09:00", endTime: "11:00", location: "Room B12", status: "proposed", confidence: "high", chunkId: expect.any(String) }),
      expect.objectContaining({ title: "Coursework due", date: "2027-02-26", startTime: null, quote: "Coursework due 26 February 2027." }),
    ]);
  });

  it("is private to the person who asked, and needs AI access to start", async () => {
    const { owner, orgId, base } = await setup();
    await as(owner.token).post(base, { timeZone: "Africa/Accra" });
    await work();

    const member = await addMember(orgId, "Member");
    expect((await as(member.token).get(base)).body.data).toEqual({ extraction: null, events: [] });
    const viewer = await addMember(orgId, "Viewer"); // may read the document, not use AI
    expect((await as(viewer.token).post(base, { timeZone: "Africa/Accra" })).status).toBe(403);
  });

  it("refuses an unknown time zone, and a document that isn't ready", async () => {
    const { owner, doc, base } = await setup();
    expect((await as(owner.token).post(base, { timeZone: "Mars/Olympus" })).body.error.code).toBe("INVALID_TIME_ZONE");
    await db.update(documents).set({ status: "processing" }).where(eq(documents.id, doc.id));
    expect((await as(owner.token).post(base, { timeZone: "UTC" })).body.error.code).toBe("DOCUMENT_NOT_READY");
  });
});

describe("reviewing and exporting", () => {
  async function ready() {
    const s = await setup();
    await as(s.owner.token).post(s.base, { timeZone: "Europe/London" });
    await work();
    const { events } = (await as(s.owner.token).get(s.base)).body.data as { events: { id: string; title: string }[] };
    return { ...s, me: as(s.owner.token), lecture: events[0]!, deadline: events[1]! };
  }

  it("edits an event, approves events, and exports only the approved ones", async () => {
    const { me, base, lecture, deadline } = await ready();
    expect((await me.get(`${base}/calendar.ics`)).body.error.code).toBe("NOTHING_APPROVED");

    const edited = await me.patch(`${base}/events/${deadline.id}`, { title: "Chemistry coursework due", startTime: "17:00" });
    expect(edited.body.data.event).toMatchObject({ title: "Chemistry coursework due", startTime: "17:00", endTime: null });
    const bad = await me.patch(`${base}/events/${deadline.id}`, { endTime: "16:00" });
    expect(bad.body.error.code).toBe("EVENT_TIMES");

    expect((await me.post(`${base}/events/status`, { ids: [lecture.id, deadline.id], status: "approved" })).body.data.changed).toBe(2);
    await me.post(`${base}/events/status`, { ids: [lecture.id], status: "dismissed" });

    const ics = await me.get(`${base}/calendar.ics`);
    expect(ics.status).toBe(200);
    expect(ics.headers["content-type"]).toMatch(/^text\/calendar/);
    expect(ics.headers["content-disposition"]).toContain("Timetable - dates.ics");
    expect(ics.text).toContain("SUMMARY:Chemistry coursework due");
    expect(ics.text).toContain("DTSTART;TZID=Europe/London:20270226T170000");
    expect(ics.text).not.toContain("Organic Chemistry");
  });

  it("asks for the term before exporting a weekly class, and keeps the term it's given", async () => {
    const { me, base, lecture } = await ready();
    await me.put(`${base}/term`, { termStart: null, termEnd: "2027-04-30" });
    await me.post(`${base}/events/status`, { ids: [lecture.id], status: "approved" });
    expect((await me.get(`${base}/calendar.ics`)).body.error.code).toBe("TERM_NEEDED");

    expect((await me.put(`${base}/term`, { termStart: "2027-04-30", termEnd: "2027-01-11" })).status).toBe(422);
    await me.put(`${base}/term`, { termStart: "2027-01-11", termEnd: "2027-04-30" });
    const ics = (await me.get(`${base}/calendar.ics`)).text;
    expect(ics).toContain("DTSTART;TZID=Europe/London:20270111T090000"); // the term's first Monday
    expect(ics).toContain("RRULE:FREQ=WEEKLY;UNTIL=20270430T225959Z");
  });

  it("reads again on request, replacing the events", async () => {
    const { me, base } = await ready();
    await me.post(base, { timeZone: "Europe/London" });
    await work(createFakeDateReader(() => ({ events: [{ title: "Coursework due", date: "2027-02-26", passage: 1, quote: "Coursework due 26 February 2027." }] })));
    const { extraction, events } = (await me.get(base)).body.data;
    expect(events.map((e: { title: string }) => e.title)).toEqual(["Coursework due"]);
    expect(extraction).toMatchObject({ status: "ready", termStart: "2027-01-11", dropped: 0 }); // the term it had stays
  });
});

describe("the worker", () => {
  it("doesn't save a reading over a newer request made while it ran", async () => {
    const { owner, base } = await setup();
    await as(owner.token).post(base, { timeZone: "UTC" });
    const claimed = (await claimDueExtraction(db, new Date(), owner.userId))!;
    await as(owner.token).post(base, { timeZone: "Africa/Accra" }); // asked again meanwhile

    expect(await saveReading(db, claimed, { events: [], dropped: 0, term: { start: null, end: null } }, "fake")).toBe(false);
    const [row] = await db.select().from(dateExtractions).where(eq(dateExtractions.id, claimed.id));
    expect(row).toMatchObject({ status: "queued", timeZone: "Africa/Accra", attempts: 0 });
  });

  it("retries a failed reading after a wait, gives up after three tries, and fails a document too long to read", async () => {
    const { owner, base } = await setup();
    await as(owner.token).post(base, { timeZone: "UTC" });
    const failing = { model: "fake", read: () => Promise.reject(new Error("model unavailable")) };

    await work(failing);
    const id = (await db.select().from(dateExtractions).where(eq(dateExtractions.userId, owner.userId)))[0]!.id;
    const load = async () => (await db.select().from(dateExtractions).where(eq(dateExtractions.id, id)))[0]!;
    expect(await load()).toMatchObject({ status: "queued", attempts: 1 });
    expect(await runDueExtraction({ db, reader: failing, forUser: owner.userId })).toBe(false); // waiting out the retry delay

    for (let attempt = 2; attempt <= 3; attempt++) {
      await db.update(dateExtractions).set({ startedAt: new Date(Date.now() - 120_000) }).where(eq(dateExtractions.id, id));
      await work(failing);
    }
    expect(await load()).toMatchObject({ status: "failed", failureReason: "processing_error", attempts: 3 });

    // Too long fails at once, without retries: trying again can't help (the limit itself is in readDates.test).
    await as(owner.token).post(base, { timeZone: "UTC" });
    await work({ model: "fake", read: () => Promise.reject(new TooLongError()) });
    expect(await load()).toMatchObject({ status: "failed", failureReason: "too_long" });
  });

  it("is deleted with its document", async () => {
    const { owner, doc, base } = await setup();
    await as(owner.token).post(base, { timeZone: "UTC" });
    await work();
    const [extraction] = await db.select().from(dateExtractions).where(eq(dateExtractions.documentId, doc.id));
    await db.delete(documents).where(eq(documents.id, doc.id));
    expect(await db.select().from(dateExtractions).where(eq(dateExtractions.id, extraction!.id))).toEqual([]);
    expect(await db.select().from(proposedEvents).where(eq(proposedEvents.extractionId, extraction!.id))).toEqual([]);
  });
});
