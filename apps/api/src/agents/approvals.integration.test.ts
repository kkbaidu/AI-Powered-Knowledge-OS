import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { AgentModel, ModelPart } from "../ai/agentModel.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { agentRuns, documents } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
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

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const embedder = createTopicEmbeddings([["refund"]]);
const appWith = (agentModel: AgentModel) =>
  createApp({ auth: testAuthConfig, pgPool: pool, redis, storage, documentQueue: noopDocumentQueue, rateLimiter: noopRateLimiter, embedder, agentModel });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

type App = ReturnType<typeof appWith>;

async function setup(model: AgentModel, agentOverrides: object = {}) {
  const { owner, orgId } = await orgOwnedByNewUser();
  const notes = await createWorkspace(db, orgId, owner.userId, { name: "Notes", visibility: "organization" });
  const base = `/api/v1/organizations/${orgId}/agents`;
  const app = appWith(model);
  const res = await request(app)
    .post(base)
    .set(as(owner.token))
    .send({ name: "Writer", instructions: "Write notes.", tools: ["search_documents", "save_note"], workspaceId: notes.id, ...agentOverrides });
  expect(res.status).toBe(201);
  return { owner, orgId, notes, app, base, agentId: res.body.data.agent.id as string };
}

const start = (app: App, token: string, base: string, agentId: string) =>
  request(app).post(`${base}/${agentId}/runs`).set(as(token)).send({ input: "Write a note about refunds" });
const decide = (app: App, token: string, base: string, agentId: string, runId: string, body: object) =>
  request(app).post(`${base}/${agentId}/runs/${runId}/decision`).set(as(token)).send(body);

const saveNote = (title = "Refunds summary", content = "Refunds take five days.") => callTool("save_note", { title, content });
const notesIn = (workspaceId: string) => db.select().from(documents).where(eq(documents.workspaceId, workspaceId));

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("an action that needs approval", () => {
  it("pauses the run without doing anything", async () => {
    const model = createFakeAgent([saveNote(), say("Saved.")]);
    const { owner, notes, app, base, agentId } = await setup(model);

    const res = await start(app, owner.token, base, agentId);

    expect(res.status).toBe(201);
    expect(res.body.data.run).toMatchObject({ status: "awaiting_approval", output: null, finishedAt: null });
    expect(res.body.data.steps.at(-1)).toMatchObject({
      kind: "tool",
      tool: "save_note",
      args: { title: "Refunds summary", content: "Refunds take five days." }, // what the person approves
      approval: "pending",
      result: null,
      decidedAt: null,
    });
    expect(await notesIn(notes.id)).toEqual([]);
    expect(model.requests).toHaveLength(1); // the model waits too
  });

  it("runs once approved, with the person's permissions, and the run carries on", async () => {
    const model = createFakeAgent([saveNote(), say("Saved the note.")]);
    const { owner, notes, app, base, agentId } = await setup(model);
    const runId = (await start(app, owner.token, base, agentId)).body.data.run.id;

    const res = await decide(app, owner.token, base, agentId, runId, { approve: true });

    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: "completed", output: "Saved the note." });
    const [note] = await notesIn(notes.id);
    expect(note).toMatchObject({ name: "Refunds summary.md", mimeType: "text/markdown", uploadedBy: owner.userId, status: "uploaded" });
    expect(storage.files.get(note!.storageKey)!.toString()).toBe("# Refunds summary\n\nRefunds take five days.\n");
    expect(res.body.data.steps[1]).toMatchObject({
      approval: "approved",
      error: null,
      result: { document: { id: note!.id, name: "Refunds summary.md" }, workspace: { id: notes.id } },
    });
    expect(res.body.data.steps[1].decidedAt).not.toBeNull();

    // The model got its own turn back unchanged (thought signature too), then the result.
    const turns = model.requests[1]!.turns;
    expect(turns[1]).toEqual({ role: "model", parts: saveNote() });
    expect(turns[2]).toMatchObject({ role: "tool", results: [{ id: "call-save_note", name: "save_note", output: { document: { id: note!.id } } }] });
    // The saved state is gone: it held what the agent had read.
    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    expect(run!.state).toBeNull();
  });

  it("keeps a note's own heading instead of adding a second", async () => {
    const { owner, notes, app, base, agentId } = await setup(createFakeAgent([saveNote("Refunds", "# Refund rules\n\nFive days."), say("Saved.")]));
    await decide(app, owner.token, base, agentId, (await start(app, owner.token, base, agentId)).body.data.run.id, { approve: true });
    const [note] = await notesIn(notes.id);
    expect(storage.files.get(note!.storageKey)!.toString()).toBe("# Refund rules\n\nFive days.\n");
  });

  it("tells the model when it is declined, with the reason", async () => {
    const model = createFakeAgent([saveNote(), say("Understood, not saved.")]);
    const { owner, notes, app, base, agentId } = await setup(model);
    const runId = (await start(app, owner.token, base, agentId)).body.data.run.id;

    const res = await decide(app, owner.token, base, agentId, runId, { approve: false, reason: "Wrong numbers" });

    expect(res.body.data.run).toMatchObject({ status: "completed", output: "Understood, not saved." });
    expect(res.body.data.steps[1]).toMatchObject({ approval: "rejected", error: "REJECTED", result: null });
    expect(model.requests[1]!.turns.at(-1)).toMatchObject({
      role: "tool",
      results: [{ output: { error: "The person running this agent declined this action: Wrong numbers" } }],
    });
    expect(await notesIn(notes.id)).toEqual([]);
  });

  it("can be decided once: a second click, even at the same moment, does nothing", async () => {
    const { owner, notes, app, base, agentId } = await setup(createFakeAgent([saveNote(), say("Saved.")]));
    const runId = (await start(app, owner.token, base, agentId)).body.data.run.id;

    const both = await Promise.all([
      decide(app, owner.token, base, agentId, runId, { approve: true }),
      decide(app, owner.token, base, agentId, runId, { approve: true }),
    ]);

    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.error.code).toBe("RUN_NOT_AWAITING_APPROVAL");
    expect(await notesIn(notes.id)).toHaveLength(1);
    expect((await decide(app, owner.token, base, agentId, runId, { approve: false })).status).toBe(409);
  });

  it("is decided only by the person who ran it", async () => {
    const { owner, orgId, notes, app, base, agentId } = await setup(createFakeAgent([saveNote(), say("Saved.")]));
    const runId = (await start(app, owner.token, base, agentId)).body.data.run.id;
    const colleague = await addMember(orgId, "Admin"); // can do almost anything, but it is not their run

    expect((await decide(app, colleague.token, base, agentId, runId, { approve: true })).status).toBe(404);
    expect(await notesIn(notes.id)).toEqual([]);
  });

  it("is checked again when approved: the agent lost the tool while it waited", async () => {
    const { owner, notes, app, base, agentId } = await setup(createFakeAgent([saveNote(), say("Could not save.")]));
    const runId = (await start(app, owner.token, base, agentId)).body.data.run.id;
    await request(app).patch(`${base}/${agentId}`).set(as(owner.token)).send({ tools: ["search_documents"] });

    const res = await decide(app, owner.token, base, agentId, runId, { approve: true });

    expect(res.body.data.steps[1]).toMatchObject({ approval: "approved", error: "There is no tool called save_note." });
    expect(await notesIn(notes.id)).toEqual([]);
    expect(res.body.data.run.status).toBe("completed");
  });

  it("expires after a day", async () => {
    const { owner, notes, app, base, agentId } = await setup(createFakeAgent([saveNote(), say("Saved.")]));
    const runId = (await start(app, owner.token, base, agentId)).body.data.run.id;
    await db
      .update(agentRuns)
      .set({ state: sql`jsonb_set(${agentRuns.state}, '{held,pausedAt}', to_jsonb(${Date.now() - 25 * 3_600_000}::bigint))` })
      .where(eq(agentRuns.id, runId));

    const res = await decide(app, owner.token, base, agentId, runId, { approve: true });

    expect(res.body.data.run).toMatchObject({ status: "failed", error: "APPROVAL_EXPIRED" });
    expect(res.body.data.steps[1]).toMatchObject({ approval: "expired" });
    expect(await notesIn(notes.id)).toEqual([]);
  });
});

describe("checks before asking anyone", () => {
  it("never asks to write outside the agent's workspace", async () => {
    const elsewhere = crypto.randomUUID();
    const model = createFakeAgent([callTool("save_note", { title: "x", content: "y", workspaceId: elsewhere }), say("Could not.")]);
    const { owner, app, base, agentId } = await setup(model);

    const res = await start(app, owner.token, base, agentId);

    expect(res.body.data.run.status).toBe("completed");
    expect(res.body.data.steps[1]).toMatchObject({ approval: null, error: "This agent can only save notes in its own workspace." });
  });

  it("never asks to write where the person cannot", async () => {
    let hidden = ""; // created below; the model asks for it when the run starts
    const model = createFakeAgent([() => callTool("save_note", { title: "x", content: "y", workspaceId: hidden }), say("Could not.")]);
    const { orgId, owner, app, base, agentId } = await setup(model, { workspaceId: undefined });
    hidden = (await createWorkspace(db, orgId, owner.userId, { name: "Private", visibility: "private" })).id;
    const developer = await addMember(orgId, "Developer");

    const res = await start(app, developer.token, base, agentId);

    expect(res.body.data.steps[1]).toMatchObject({ approval: null, error: "Workspace not found." });
  });

  it("holds one change at a time; reads in the same step still run", async () => {
    const step: ModelPart[] = [
      { type: "call", id: "r", name: "search_documents", args: { query: "refunds" } },
      { type: "call", id: "w1", name: "save_note", args: { title: "One", content: "a" } },
      { type: "call", id: "w2", name: "save_note", args: { title: "Two", content: "b" } },
    ];
    const model = createFakeAgent([step, say("Done.")]);
    const { owner, notes, app, base, agentId } = await setup(model);

    const paused = await start(app, owner.token, base, agentId);
    expect(paused.body.data.steps.slice(1).map((s: { tool: string; approval: string | null; error: string | null }) => [s.tool, s.approval, s.error])).toEqual([
      ["search_documents", null, null],
      ["save_note", "pending", null],
      ["save_note", null, "Only one change can wait for approval at a time. Ask again after this one is decided."],
    ]);

    await decide(app, owner.token, base, agentId, paused.body.data.run.id, { approve: true });

    // All three results go back in one turn, in call order, ids matched.
    expect(model.requests[1]!.turns.at(-1)).toMatchObject({ role: "tool", results: [{ id: "r" }, { id: "w1" }, { id: "w2" }] });
    expect((await notesIn(notes.id)).map((d) => d.name)).toEqual(["One.md"]);
  });
});
