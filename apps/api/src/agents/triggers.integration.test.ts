import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { AgentModel } from "../ai/agentModel.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { agentRuns, agentTriggers, documentChunks, documents, organizationMembers, roles } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { sweepQueuedRuns } from "../ingestion/sweep.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { callTool, createFakeAgent, say } from "../test/agentModel.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createTopicEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { runQueued } from "./runQueued.js";
import { triggerInput } from "./triggers.repository.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const embedder = createTopicEmbeddings([["refund"]]);
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const never = new AbortController().signal;

const appWith = (agentModel: AgentModel = createFakeAgent([say("ok")])) =>
  createApp({ auth: testAuthConfig, pgPool: pool, redis, storage, documentQueue: noopDocumentQueue, rateLimiter: noopRateLimiter, embedder, agentModel });

// Records what was queued, like the BullMQ queue would receive it.
function recordingQueue() {
  const added: string[] = [];
  return { added, add: async (id: string) => void added.push(id) };
}

async function setup(agent: object = {}) {
  const { owner, orgId } = await orgOwnedByNewUser();
  const inbox = await createWorkspace(db, orgId, owner.userId, { name: "Inbox", visibility: "organization" });
  const other = await createWorkspace(db, orgId, owner.userId, { name: "Other", visibility: "organization" });
  const base = `/api/v1/organizations/${orgId}/agents`;
  const app = appWith();
  const res = await request(app)
    .post(base)
    .set(as(owner.token))
    .send({ name: "Summarizer", instructions: "Summarize new documents and save the summary.", tools: ["read_document", "save_note"], workspaceId: inbox.id, ...agent });
  expect(res.status).toBe(201);
  return { owner, orgId, inbox, other, base, app, agentId: res.body.data.agent.id as string };
}

const turnOn = (s: Awaited<ReturnType<typeof setup>>, token = s.owner.token) => request(s.app).put(`${s.base}/${s.agentId}/trigger`).set(as(token));

// A person uploads a file and the worker processes it.
async function upload(workspace: { id: string; organizationId: string } & Record<string, unknown>, userId: string, name: string, queue = recordingQueue()) {
  const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace as never, userId, {
    name,
    content: Buffer.from(`# ${name}\n\nRefunds take five days.\n`),
  });
  await processDocument({ db, storage, embedder, agentQueue: queue }, doc.id);
  return { doc, queue };
}

const runsFor = (agentId: string) => db.select().from(agentRuns).where(eq(agentRuns.agentId, agentId));

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("turning a trigger on and off", () => {
  it("runs as the person who turned it on; others see that it is on, not as whom", async () => {
    const s = await setup();
    const admin = await addMember(s.orgId, "Admin");

    const on = await turnOn(s);
    expect(on.status).toBe(200);
    expect(on.body.data.agent.trigger).toEqual({ event: "document_ready", runsAsYou: true });
    const seen = await request(s.app).get(`${s.base}/${s.agentId}`).set(as(admin.token));
    expect(seen.body.data.agent.trigger).toEqual({ event: "document_ready", runsAsYou: false });

    // Turning it on again moves it to the new person.
    await turnOn(s, admin.token);
    const [trigger] = await db.select().from(agentTriggers).where(eq(agentTriggers.agentId, s.agentId));
    expect(trigger!.userId).toBe(admin.userId);

    const off = await request(s.app).delete(`${s.base}/${s.agentId}/trigger`).set(as(s.owner.token));
    expect(off.body.data.agent.trigger).toBeNull();
  });

  it("needs an agent that works in one workspace, and keeps it that way", async () => {
    const unscoped = await setup({ workspaceId: undefined });
    expect((await turnOn(unscoped)).body.error.code).toBe("AGENT_NEEDS_WORKSPACE");

    const s = await setup();
    await turnOn(s);
    const res = await request(s.app).patch(`${s.base}/${s.agentId}`).set(as(s.owner.token)).send({ workspaceId: null });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("TRIGGER_NEEDS_WORKSPACE");
  });

  it("is for people who may change agents", async () => {
    const s = await setup();
    const member = await addMember(s.orgId, "Member"); // no agent permissions at all
    expect((await turnOn(s, member.token)).status).toBe(403);
  });
});

describe("a new document", () => {
  it("queues one run for the agent, with the run saved before the queue hears of it", async () => {
    const s = await setup();
    await turnOn(s);

    const { doc, queue } = await upload(s.inbox, s.owner.userId, "Refund policy.md");

    const [run] = await runsFor(s.agentId);
    expect(run).toMatchObject({ status: "queued", userId: s.owner.userId, documentId: doc.id, input: triggerInput("Refund policy.md", doc.id) });
    expect(queue.added).toEqual([run!.id]);
  });

  it("starts nothing outside the agent's workspace, or when the trigger is off", async () => {
    const s = await setup();
    await upload(s.inbox, s.owner.userId, "Before.md"); // not on yet
    await turnOn(s);
    await upload(s.other, s.owner.userId, "Elsewhere.md");
    expect(await runsFor(s.agentId)).toEqual([]);
  });

  it("is handled once, even when processed again (a new embedding model, say)", async () => {
    const s = await setup();
    await turnOn(s);
    const { doc } = await upload(s.inbox, s.owner.userId, "Refund policy.md");

    await db.delete(documentChunks).where(eq(documentChunks.documentId, doc.id));
    await db.update(documents).set({ status: "uploaded" }).where(eq(documents.id, doc.id));
    const again = recordingQueue();
    await processDocument({ db, storage, embedder, agentQueue: again }, doc.id);

    expect(await runsFor(s.agentId)).toHaveLength(1);
    expect(again.added).toEqual([]);
  });

  it("is still run when the queue never heard of it: the sweep finds it", async () => {
    const s = await setup();
    await turnOn(s);
    const down = { add: async () => Promise.reject(new Error("redis down")) };
    await upload(s.inbox, s.owner.userId, "Refund policy.md", down as never);
    const [run] = await runsFor(s.agentId);

    const queue = recordingQueue();
    await sweepQueuedRuns(db, queue, Date.now() + 120_000); // two minutes later
    expect(queue.added).toContain(run!.id);
  });
});

describe("a triggered run", () => {
  it("reads the document and waits for its owner to approve the summary, which starts nothing", async () => {
    const s = await setup();
    await turnOn(s);
    const { doc } = await upload(s.inbox, s.owner.userId, "Refund policy.md");
    const [queued] = await runsFor(s.agentId);
    const model = createFakeAgent([
      callTool("read_document", { documentId: doc.id }),
      callTool("save_note", { title: "Summary of Refund policy", content: "Refunds take five days [1]." }),
      say("Saved a summary."),
    ]);

    const paused = await runQueued({ db, storage, embedder, documentQueue: noopDocumentQueue, agentModel: model }, queued!.id, never);

    expect(paused).toMatchObject({ status: "awaiting_approval", model: "fake-agent" });
    expect(model.requests[0]!.turns[0]).toEqual({ role: "user", text: triggerInput("Refund policy.md", doc.id) });

    // The owner finds it among their runs, and approves it like any other.
    const app = appWith(model);
    const list = await request(app).get(`${s.base}/${s.agentId}/runs`).set(as(s.owner.token));
    expect(list.body.data.runs[0]).toMatchObject({ id: queued!.id, status: "awaiting_approval", documentId: doc.id });
    const decided = await request(app).post(`${s.base}/${s.agentId}/runs/${queued!.id}/decision`).set(as(s.owner.token)).send({ approve: true });
    expect(decided.body.data.run).toMatchObject({ status: "completed", output: "Saved a summary." });

    // The summary is an agent's document: processing it queues no run, so no loop.
    const [summary] = await db
      .select()
      .from(documents)
      .where(and(eq(documents.workspaceId, s.inbox.id), eq(documents.name, "Summary of Refund policy.md")));
    expect(summary!.origin).toBe("agent");
    const queue = recordingQueue();
    await processDocument({ db, storage, embedder, agentQueue: queue }, summary!.id);
    expect(queue.added).toEqual([]);
    expect(await runsFor(s.agentId)).toHaveLength(1);
  });

  it("runs once when the queue delivers it twice", async () => {
    const s = await setup();
    await turnOn(s);
    await upload(s.inbox, s.owner.userId, "Refund policy.md");
    const [queued] = await runsFor(s.agentId);
    const model = createFakeAgent([say("Nothing to do.")]);
    const deps = { db, storage, embedder, documentQueue: noopDocumentQueue, agentModel: model };

    const [a, b] = await Promise.all([runQueued(deps, queued!.id, never), runQueued(deps, queued!.id, never)]);

    expect([a?.status, b?.status].sort()).toEqual(["completed", undefined]);
    expect(model.requests).toHaveLength(1);
  });

  it("uses the person's permissions as they are now, not when the trigger was set", async () => {
    const s = await setup();
    const dev = await addMember(s.orgId, "Developer");
    await turnOn(s, dev.token);
    await upload(s.inbox, s.owner.userId, "Refund policy.md");
    const [queued] = await runsFor(s.agentId);

    // Demoted to Member, who may not run agents.
    const [member] = await db.select().from(roles).where(and(eq(roles.organizationId, s.orgId), eq(roles.name, "Member")));
    await db.update(organizationMembers).set({ roleId: member!.id }).where(eq(organizationMembers.userId, dev.userId));
    const model = createFakeAgent([say("Should not run.")]);

    expect(await runQueued({ db, storage, embedder, documentQueue: noopDocumentQueue, agentModel: model }, queued!.id, never)).toBeNull();
    const [run] = await runsFor(s.agentId);
    expect(run).toMatchObject({ status: "failed", error: "TRIGGER_NOT_ALLOWED" });
    expect(model.requests).toEqual([]);
  });

  it("stops when the person it runs as leaves the organization", async () => {
    const s = await setup();
    const dev = await addMember(s.orgId, "Developer");
    await turnOn(s, dev.token);
    await db.delete(organizationMembers).where(and(eq(organizationMembers.userId, dev.userId), eq(organizationMembers.organizationId, s.orgId)));

    expect(await db.select().from(agentTriggers).where(eq(agentTriggers.agentId, s.agentId))).toEqual([]);
    await upload(s.inbox, s.owner.userId, "Refund policy.md");
    expect(await runsFor(s.agentId)).toEqual([]);
  });
});
