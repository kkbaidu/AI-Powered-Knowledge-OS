import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { AgentModel, AgentRequest } from "../ai/agentModel.js";
import { ChatModelError } from "../ai/geminiChat.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { agentRuns, agentRunSteps } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { deleteDocument, uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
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
import { findAgent } from "./agents.repository.js";
import { runAgent } from "./runAgent.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const embedder = createTopicEmbeddings([["refund", "money back"], ["holiday"]]);
const appWith = (agentModel?: AgentModel) =>
  createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage,
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    embedder,
    ...(agentModel ? { agentModel } : {}),
  });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });

async function addDocument(workspace: Awaited<ReturnType<typeof createWorkspace>>, userId: string, text: string) {
  const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, userId, {
    name: `${crypto.randomUUID()}.txt`,
    content: Buffer.from(text),
  });
  await processDocument({ db, storage, embedder }, doc.id);
  return doc;
}

async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const open = await createWorkspace(db, orgId, owner.userId, { name: "Open", visibility: "organization" });
  const hidden = await createWorkspace(db, orgId, owner.userId, { name: "Hidden", visibility: "private" });
  const base = `/api/v1/organizations/${orgId}/agents`;
  return { owner, orgId, open, hidden, base };
}

const helper = { name: "Policy helper", instructions: "Answer policy questions briefly.", tools: ["search_documents", "read_document"] };
async function createAgent(app: ReturnType<typeof appWith>, token: string, base: string, body: object = helper) {
  const res = await request(app).post(base).set(as(token)).send(body);
  expect(res.status).toBe(201);
  return res.body.data.agent.id as string;
}
const run = (app: ReturnType<typeof appWith>, token: string, base: string, agentId: string, input: string) =>
  request(app).post(`${base}/${agentId}/runs`).set(as(token)).send({ input });

// The text of every tool result the model was shown, across the whole run.
const shownToModel = (requests: AgentRequest[]) => JSON.stringify(requests.at(-1)!.turns.filter((t) => t.role === "tool"));

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("running an agent", () => {
  it("searches, answers with citations, and keeps every step", async () => {
    const { owner, open, base } = await setup();
    const doc = await addDocument(open, owner.userId, "Refunds are approved by finance within five days.");
    const model = createFakeAgent([callTool("search_documents", { query: "refund approval" }), say("Finance approves refunds within five days [1]. Also [7].")]);
    const app = appWith(model);
    const agentId = await createAgent(app, owner.token, base);

    const res = await run(app, owner.token, base, agentId, "Who approves refunds?");

    expect(res.status).toBe(201);
    expect(res.body.data.run).toMatchObject({ status: "completed", input: "Who approves refunds?", output: "Finance approves refunds within five days [1]. Also [7].", error: null });
    expect(res.body.data.steps).toMatchObject([
      { position: 0, kind: "model", text: null },
      { position: 1, kind: "tool", tool: "search_documents", args: { query: "refund approval" }, error: null },
      { position: 2, kind: "model", text: "Finance approves refunds within five days [1]. Also [7]." },
    ]);
    // The trace says what was found, not the text of it.
    expect(res.body.data.steps[1].result.results[0]).toEqual({ source: 1, document: { id: doc.id, name: doc.name }, section: null, page: null });
    // [7] was never shown to the agent, so it is not a citation.
    expect(res.body.data.citations).toEqual([
      { number: 1, source: expect.objectContaining({ text: "Refunds are approved by finance within five days.", document: { id: doc.id, name: doc.name } }) },
    ]);

    // The model saw our rules, the agent's instructions, its tools, and the passage.
    const [first, second] = model.requests;
    expect(first!.system).toContain("Answer policy questions briefly.");
    expect(first!.tools.map((t) => t.name)).toEqual(["search_documents", "read_document"]);
    expect(second!.turns.at(-1)).toMatchObject({ role: "tool", results: [{ id: "call-search_documents", name: "search_documents" }] });
    expect(shownToModel(model.requests)).toContain("Refunds are approved by finance");

    const [saved] = await db.select().from(agentRuns).where(eq(agentRuns.id, res.body.data.run.id));
    expect(saved).toMatchObject({ model: "fake-agent", inputTokens: 200, outputTokens: 20 });
  });

  it("reads a document part by part", async () => {
    const { owner, open, base } = await setup();
    const doc = await addDocument(open, owner.userId, "Holiday policy. Everyone gets 25 days.");
    const model = createFakeAgent([callTool("read_document", { documentId: doc.id }), say("25 days [1].")]);
    const app = appWith(model);

    const res = await run(app, owner.token, base, await createAgent(app, owner.token, base), "Summarize the holiday policy");

    expect(res.body.data.run.status).toBe("completed");
    expect(res.body.data.steps[1].result).toEqual({ document: { id: doc.id, name: doc.name }, parts: [{ source: 1, section: null, page: null }], nextPart: null });
    expect(res.body.data.citations[0].source.document.id).toBe(doc.id);
  });

  it("works out a total over a whole table, and can correct a wrong column", async () => {
    const { owner, open, base } = await setup();
    const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, open, owner.userId, {
      name: "refunds.csv",
      content: Buffer.from(`Refund,Amount\n${Array.from({ length: 300 }, (_, i) => `Refund number ${i + 1},$${i + 1}`).join("\n")}`),
    });
    await processDocument({ db, storage, embedder }, doc.id);
    const model = createFakeAgent([
      callTool("search_documents", { query: "refund" }),
      callTool("calculate_table", { source: 1, operation: "sum", column: "Cost" }),
      callTool("calculate_table", { source: 1, operation: "sum", column: "Amount" }),
      say("Refunds come to $45,150 [1]."),
    ]);
    const app = appWith(model);
    const agentId = await createAgent(app, owner.token, base, { ...helper, tools: ["search_documents", "calculate_table"] });
    const res = await run(app, owner.token, base, agentId, "What do refunds come to?");

    expect(res.body.data.run.status).toBe("completed");
    expect(res.body.data.steps[3].error).toBe("Can't work that out: no column Cost. The columns are: Refund (text), Amount (number).");
    expect(shownToModel(model.requests)).toContain("Result: $45,150");
    expect(res.body.data.steps[5].result).toMatchObject({ document: { id: doc.id }, section: "worked out by Atlas from every row" });
    expect(res.body.data.steps[5].result.text).toBeUndefined(); // the trace keeps no document text
  });

  it("reaches only what the person running it can see, whoever made the agent", async () => {
    const { owner, orgId, open, hidden, base } = await setup();
    await addDocument(open, owner.userId, "Refunds: the public policy.");
    const secret = await addDocument(hidden, owner.userId, "Refunds: the secret settlement.");
    const colleague = await addMember(orgId, "Developer"); // may run agents, cannot see Hidden
    const model = createFakeAgent([
      [
        { type: "call", id: "a", name: "search_documents", args: { query: "refunds" } },
        // As a prompt injection or a guess might: the id of a document they cannot see.
        { type: "call", id: "b", name: "read_document", args: { documentId: secret.id } },
      ],
      say("Done."),
    ]);
    const app = appWith(model);
    const agentId = await createAgent(app, owner.token, base); // made by the owner, who sees everything

    const res = await run(app, colleague.token, base, agentId, "refunds?");

    expect(res.body.data.run.status).toBe("completed");
    expect(shownToModel(model.requests)).toContain("the public policy");
    expect(shownToModel(model.requests)).not.toContain("secret settlement");
    // Same answer as for a document that does not exist.
    expect(res.body.data.steps[2]).toMatchObject({ tool: "read_document", result: null, error: "Document not found." });
  });

  it("refuses a tool the agent was not given, and the model can carry on", async () => {
    const { owner, open, base } = await setup();
    const doc = await addDocument(open, owner.userId, "Refunds take five days.");
    const model = createFakeAgent([callTool("read_document", { documentId: doc.id }), say("I could not read it.")]);
    const app = appWith(model);
    const agentId = await createAgent(app, owner.token, base, { ...helper, tools: ["search_documents"] });

    const res = await run(app, owner.token, base, agentId, "Read it");

    expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(["search_documents"]);
    expect(res.body.data.steps[1]).toMatchObject({ tool: "read_document", error: "There is no tool called read_document." });
    expect(shownToModel(model.requests)).not.toContain("five days");
    expect(res.body.data.run).toMatchObject({ status: "completed", output: "I could not read it." });
  });

  it("stops a model that keeps calling tools, and makes it answer", async () => {
    const { owner, base } = await setup();
    const model = createFakeAgent([
      (req) => (req.allowTools ? callTool("search_documents", { query: "again" }) : say("Best I can do.")),
    ]);
    const app = appWith(model);
    const agentId = await createAgent(app, owner.token, base);

    const res = await run(app, owner.token, base, agentId, "loop forever");

    // 6 model calls: 5 with tools, then 1 that must answer.
    expect(model.requests.map((r) => r.allowTools)).toEqual([true, true, true, true, true, false]);
    expect(res.body.data.steps.filter((s: { kind: string }) => s.kind === "tool")).toHaveLength(5);
    expect(res.body.data.run).toMatchObject({ status: "completed", output: "Best I can do." });
  });

  it("caps tool calls within a step too", async () => {
    const { owner, orgId, base } = await setup();
    const many = Array.from({ length: 4 }, (_, i) => ({ type: "call" as const, id: `c${i}`, name: "search_documents", args: { query: `q${i}` } }));
    const model = createFakeAgent([many, say("Answer.")]);
    const app = appWith(model);
    const viewer = { organizationId: orgId, userId: owner.userId, permissions: new Set(["workspace.manage"]) };
    const agent = (await findAgent(db, viewer, await createAgent(app, owner.token, base)))!;

    const result = await runAgent(
      { db, embedder, agentModel: model },
      viewer,
      agent,
      "many",
      new AbortController().signal,
      { modelCalls: 6, toolCalls: 2, timeMs: 10_000 },
    );

    const steps = await db.select().from(agentRunSteps).where(eq(agentRunSteps.runId, result.id));
    expect(steps.filter((s) => s.kind === "tool").map((s) => s.error)).toEqual([null, null, "TOOL_LIMIT", "TOOL_LIMIT"]);
    expect(model.requests[1]!.allowTools).toBe(false); // the budget is spent
    expect(result.status).toBe("completed");
  });

  it("saves a failed run when the model fails, with the reason", async () => {
    const { owner, base } = await setup();
    const app = appWith(createFakeAgent([new ChatModelError("rate_limited", "429")]));
    const res = await run(app, owner.token, base, await createAgent(app, owner.token, base), "anything");
    expect(res.status).toBe(201);
    expect(res.body.data.run).toMatchObject({ status: "failed", error: "AI_BUSY", output: null });
  });

  it("fails a run whose model gives no answer", async () => {
    const { owner, base } = await setup();
    const app = appWith(createFakeAgent([say("  ")]));
    const res = await run(app, owner.token, base, await createAgent(app, owner.token, base), "anything");
    expect(res.body.data.run).toMatchObject({ status: "failed", error: "NO_ANSWER" });
  });

  it("answers 503 when no model is configured", async () => {
    const { owner, base } = await setup();
    const app = appWith();
    const res = await run(app, owner.token, base, await createAgent(app, owner.token, base), "anything");
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("AI_UNAVAILABLE");
  });

  it("keeps runs private, and hides a deleted source", async () => {
    const { owner, orgId, open, base } = await setup();
    const doc = await addDocument(open, owner.userId, "Refunds take five days.");
    const app = appWith(createFakeAgent([callTool("search_documents", { query: "refunds" }), say("Five days [1].")]));
    const agentId = await createAgent(app, owner.token, base);
    const runId = (await run(app, owner.token, base, agentId, "refunds?")).body.data.run.id;
    const colleague = await addMember(orgId, "Developer");

    expect((await request(app).get(`${base}/${agentId}/runs`).set(as(owner.token))).body.data.runs).toHaveLength(1);
    expect((await request(app).get(`${base}/${agentId}/runs`).set(as(colleague.token))).body.data.runs).toEqual([]);
    expect((await request(app).get(`${base}/${agentId}/runs/${runId}`).set(as(colleague.token))).status).toBe(404);

    await deleteDocument({ db, storage }, open.id, doc.id, null);
    const after = await request(app).get(`${base}/${agentId}/runs/${runId}`).set(as(owner.token));
    expect(after.body.data.citations).toEqual([{ number: 1, source: null }]);
    expect(JSON.stringify(after.body.data.steps)).not.toContain("five days");
  });
});

describe("managing agents", () => {
  it("needs agent.create to make, change or delete one, and agent.execute to see one", async () => {
    const { owner, orgId, base } = await setup();
    const app = appWith();
    const agentId = await createAgent(app, owner.token, base);
    const member = await addMember(orgId, "Member"); // no agent permissions by default
    const developer = await addMember(orgId, "Developer");

    expect((await request(app).get(base).set(as(member.token))).status).toBe(403);
    expect((await request(app).get(base).set(as(developer.token))).body.data.agents.map((a: { id: string }) => a.id)).toEqual([agentId]);

    const changed = await request(app).patch(`${base}/${agentId}`).set(as(developer.token)).send({ name: "Renamed", description: null });
    expect(changed.body.data.agent).toMatchObject({ name: "Renamed", description: null, tools: helper.tools });
    expect((await request(app).delete(`${base}/${agentId}`).set(as(developer.token))).status).toBe(204);
    expect((await request(app).get(`${base}/${agentId}`).set(as(developer.token))).status).toBe(404);
  });

  it("validates the settings", async () => {
    const { owner, base } = await setup();
    const app = appWith();
    const res = await request(app).post(base).set(as(owner.token)).send({ ...helper, tools: ["send_email"] });
    expect(res.status).toBe(422);
    expect((await request(app).patch(`${base}/${await createAgent(app, owner.token, base)}`).set(as(owner.token)).send({})).status).toBe(422);
  });

  it("hides an agent scoped to a workspace the person cannot see", async () => {
    const { owner, orgId, hidden, base } = await setup();
    const app = appWith(createFakeAgent([say("x")]));
    const agentId = await createAgent(app, owner.token, base, { ...helper, workspaceId: hidden.id });
    const colleague = await addMember(orgId, "Developer");

    expect((await request(app).get(base).set(as(colleague.token))).body.data.agents).toEqual([]);
    expect((await request(app).get(`${base}/${agentId}`).set(as(colleague.token))).status).toBe(404);
    expect((await run(app, colleague.token, base, agentId, "hi")).status).toBe(404);
    // Nor can they scope one there.
    const scoped = await request(app).post(base).set(as(colleague.token)).send({ ...helper, workspaceId: hidden.id });
    expect(scoped.status).toBe(404);
    expect(scoped.body.error.code).toBe("WORKSPACE_NOT_FOUND");
  });

  it("keeps another organization's agents out of reach", async () => {
    const first = await setup();
    const second = await setup();
    const app = appWith();
    const agentId = await createAgent(app, first.owner.token, first.base);
    expect((await request(app).get(`${second.base}/${agentId}`).set(as(second.owner.token))).status).toBe(404);
    expect((await request(app).delete(`${second.base}/${agentId}`).set(as(second.owner.token))).status).toBe(404);
  });
});
