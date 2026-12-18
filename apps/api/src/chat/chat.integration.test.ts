import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { ChatEvent, ChatModel, ChatRequest } from "../ai/chat.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { calculations, citations, documentChunks, documents, messages, workspaces } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { deleteDocument, uploadDocument } from "../documents/documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { createFakeChat } from "../test/chatModel.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createTopicEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { findTables } from "../tables/calculate.js";
import { NO_SOURCES_ANSWER } from "./prompt.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const embedder = createTopicEmbeddings([["refund", "money back"], ["holiday"]]);
const appWith = (chatModel?: ChatModel) =>
  createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage,
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    embedder,
    ...(chatModel ? { chatModel } : {}),
  });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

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
  const base = `/api/v1/organizations/${orgId}/conversations`;
  return { owner, orgId, open, hidden, base };
}

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
async function startConversation(app: ReturnType<typeof appWith>, token: string, base: string, body = {}) {
  const res = await request(app).post(base).set(as(token)).send(body);
  return res.body.data.conversation.id as string;
}

// Supertest waits for the stream to end, then this reads its events.
function events(text: string) {
  return text
    .trim()
    .split("\n\n")
    .map((block) => {
      const [event, data] = block.split("\n");
      return { event: event!.slice(7), data: JSON.parse(data!.slice(6)) };
    });
}
async function ask(app: ReturnType<typeof appWith>, token: string, url: string, content: string) {
  const res = await request(app).post(`${url}/messages`).set(as(token)).send({ content });
  return { res, events: res.status === 200 ? events(res.text) : [] };
}

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("asking a question", () => {
  it("streams sources, then the answer, then done, and keeps the conversation with its citations", async () => {
    const { owner, open, base } = await setup();
    const doc = await addDocument(open, owner.userId, "Refunds are approved by finance within five days.");
    const model = createFakeChat(["Refunds take ", "five days [1]", " and need approval [3]."]);
    const app = appWith(model);
    const id = await startConversation(app, owner.token, base);

    const { res, events: stream } = await ask(app, owner.token, `${base}/${id}`, "How do I get my money back?");

    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["cache-control"]).toBe("no-store, no-transform"); // or proxies buffer it
    expect(stream.map((e) => e.event)).toEqual(["sources", "token", "token", "token", "checking", "done"]);
    expect(stream[0]!.data[0]).toMatchObject({ number: 1, document: { id: doc.id }, workspace: { name: "Open" } });
    expect(stream.filter((e) => e.event === "token").map((e) => e.data.text).join("")).toBe(
      "Refunds take five days [1] and need approval [3].",
    );
    expect(stream.at(-1)!.data).toMatchObject({ status: "complete", citations: [1] }); // [3] does not exist

    const { body } = await request(app).get(`${base}/${id}`).set(as(owner.token));
    expect(body.data.conversation.title).toBe("How do I get my money back?");
    expect(body.data.messages).toMatchObject([
      { role: "user", content: "How do I get my money back?", citations: [] },
      {
        role: "assistant",
        status: "complete",
        content: "Refunds take five days [1] and need approval [3].",
        citations: [{ number: 1, source: { text: "Refunds are approved by finance within five days.", document: { id: doc.id } } }],
      },
    ]);
    const [saved] = await db.select().from(messages).where(eq(messages.id, stream.at(-1)!.data.messageId));
    // The answer's cost includes its check: 100 + 50 in, 3 + 10 out.
    expect(saved).toMatchObject({ model: "fake-chat", inputTokens: 150, outputTokens: 13 });
  });

  it("gives the model the sources and earlier turns, and only what the person can see", async () => {
    const { owner, orgId, open, hidden, base } = await setup();
    await addDocument(open, owner.userId, "Refunds: the public policy.");
    await addDocument(hidden, owner.userId, "Refunds: the secret settlement.");
    const colleague = await addMember(orgId, "Member");
    const model = createFakeChat(["Answer."]);
    const app = appWith(model);
    const id = await startConversation(app, colleague.token, base);

    await ask(app, colleague.token, `${base}/${id}`, "refunds?");
    await ask(app, colleague.token, `${base}/${id}`, "and for contractors?");

    const prompt = model.requests[1]!.messages;
    expect(prompt.map((m) => m.role)).toEqual(["user", "model", "user"]);
    expect(prompt[0]!.text).toBe("refunds?");
    expect(prompt[2]!.text).toContain("the public policy");
    expect(prompt[2]!.text).toContain("Question: and for contractors?");
    expect(JSON.stringify(model.requests)).not.toContain("secret");
  });

  it("answers without the model when nothing can be found", async () => {
    const { owner, base } = await setup();
    const model = createFakeChat();
    const app = appWith(model);
    const id = await startConversation(app, owner.token, base);

    const { events: stream } = await ask(app, owner.token, `${base}/${id}`, "anything?");

    expect(stream.map((e) => e.event)).toEqual(["sources", "token", "done"]);
    expect(stream[1]!.data.text).toBe(NO_SOURCES_ANSWER);
    expect(stream[2]!.data.grounding).toMatchObject({ verdict: "not_found", sentences: [] });
    expect(model.requests).toHaveLength(0);
  });

  it("searches only the conversation's workspace when it has one", async () => {
    const { owner, open, hidden, base } = await setup();
    await addDocument(open, owner.userId, "Refunds: open.");
    await addDocument(hidden, owner.userId, "Refunds: hidden.");
    const model = createFakeChat(["x"]);
    const app = appWith(model);
    const id = await startConversation(app, owner.token, base, { workspaceId: hidden.id });

    await ask(app, owner.token, `${base}/${id}`, "refunds");

    expect(model.requests[0]!.messages.at(-1)!.text).toContain("Refunds: hidden.");
    expect(model.requests[0]!.messages.at(-1)!.text).not.toContain("Refunds: open.");
  });
});

describe("checking the answer against its sources", () => {
  const grounding = async (app: ReturnType<typeof appWith>, token: string, url: string) =>
    (await request(app).get(url).set(as(token))).body.data.messages[1].grounding;

  it("marks each sentence, keeps the result with the answer, and says where it searched", async () => {
    const { owner, orgId, open, base } = await setup();
    await addDocument(open, owner.userId, "Refunds take five days.");
    const colleague = await addMember(orgId, "Member");
    const model = createFakeChat(["Refunds take five days [1]. ", "Here is more. ", "Cash is refunded at once [1]."], {
      verdicts: ["supported", "no_claim", "unsupported"],
    });
    const app = appWith(model);
    const id = await startConversation(app, colleague.token, base);

    const { events: stream } = await ask(app, colleague.token, `${base}/${id}`, "refunds?");

    const check = model.requests[1]!;
    expect(check.responseSchema).toBeDefined();
    expect(check.messages[0]!.text).toContain("Refunds take five days.");
    const done = stream.at(-1)!.data;
    expect(done.grounding.verdict).toBe("partial");
    expect(done.grounding.sentences.map((s: { verdict: string }) => s.verdict)).toEqual(["supported", "no_claim", "unsupported"]);
    // A member sees the organization's workspaces, not the owner's private one.
    expect(done.grounding.searched).toEqual([{ id: open.id, name: "Open" }]);
    expect(await grounding(app, colleague.token, `${base}/${id}`)).toEqual(done.grounding);
  });

  it("is grounded when every claim is supported, and searched only the conversation's workspace", async () => {
    const { owner, hidden, base } = await setup();
    await addDocument(hidden, owner.userId, "Refunds take five days.");
    const app = appWith(createFakeChat(["Refunds take five days [1]."]));
    const id = await startConversation(app, owner.token, base, { workspaceId: hidden.id });

    await ask(app, owner.token, `${base}/${id}`, "refunds?");

    expect(await grounding(app, owner.token, `${base}/${id}`)).toMatchObject({
      verdict: "grounded",
      searched: [{ id: hidden.id, name: "Hidden" }],
    });
  });

  it("counts an answer nothing supports, or a refusal, as not found; a refusal needs no check", async () => {
    const { owner, open, base } = await setup();
    await addDocument(open, owner.userId, "Refunds take five days.");
    const unsupported = appWith(createFakeChat(["Refunds take a year [1]."], { verdicts: ["unsupported"] }));
    const first = await startConversation(unsupported, owner.token, base);
    await ask(unsupported, owner.token, `${base}/${first}`, "refunds?");
    expect((await grounding(unsupported, owner.token, `${base}/${first}`)).verdict).toBe("not_found");

    const refusing = createFakeChat(["I couldn't find that in your documents."]);
    const app = appWith(refusing);
    const second = await startConversation(app, owner.token, base);
    const { events: stream } = await ask(app, owner.token, `${base}/${second}`, "holidays?");
    expect(stream.map((e) => e.event)).not.toContain("checking");
    expect(refusing.requests).toHaveLength(1);
    expect(stream.at(-1)!.data.grounding).toMatchObject({ verdict: "not_found", sentences: [{ verdict: "no_claim" }] });
  });

  it("keeps the answer, marked unchecked, when the check fails", async () => {
    const { owner, open, base } = await setup();
    await addDocument(open, owner.userId, "Refunds take five days.");
    const app = appWith(createFakeChat(["Refunds take five days [1]."], { verdicts: "fail" }));
    const id = await startConversation(app, owner.token, base);

    const { events: stream } = await ask(app, owner.token, `${base}/${id}`, "refunds?");

    expect(stream.at(-1)).toMatchObject({ event: "done", data: { status: "complete", grounding: { verdict: "unchecked" } } });
    const [saved] = await db.select().from(messages).where(eq(messages.id, stream.at(-1)!.data.messageId));
    expect(saved).toMatchObject({ status: "complete", content: "Refunds take five days [1]." });
  });

  it("isn't run for an answer that didn't finish", async () => {
    const { owner, open, base } = await setup();
    await addDocument(open, owner.userId, "Refunds.");
    const model = createFakeChat(["Partial [1] ", "answer"], { failAfter: 1 });
    const app = appWith(model);
    const id = await startConversation(app, owner.token, base);

    await ask(app, owner.token, `${base}/${id}`, "refunds");

    expect(model.requests).toHaveLength(1);
    expect(await grounding(app, owner.token, `${base}/${id}`)).toBeNull();
  });
});

describe("when things go wrong", () => {
  it("keeps the partial answer as failed and tells the client", async () => {
    const { owner, open, base } = await setup();
    await addDocument(open, owner.userId, "Refunds.");
    const app = appWith(createFakeChat(["Partial ", "answer"], { failAfter: 1 }));
    const id = await startConversation(app, owner.token, base);

    const { events: stream } = await ask(app, owner.token, `${base}/${id}`, "refunds");

    expect(stream.map((e) => e.event)).toEqual(["sources", "token", "error"]);
    expect(stream.at(-1)!.data.code).toBe("AI_PROVIDER_ERROR");
    const [saved] = await db.select().from(messages).where(eq(messages.id, stream.at(-1)!.data.messageId));
    expect(saved).toMatchObject({ status: "failed", content: "Partial " });
  });

  it("stops the model when the person goes away, and keeps what was written", async () => {
    const { owner, open, base } = await setup();
    await addDocument(open, owner.userId, "Refunds.");
    const model = createFakeChat(["Started ", "never sent"], { holdAfter: 1 });
    const server = appWith(model).listen(0);
    const id = await startConversation(appWith(model), owner.token, base);

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          port: (server.address() as AddressInfo).port,
          path: `${base}/${id}/messages`,
          method: "POST",
          headers: { ...as(owner.token), "content-type": "application/json" },
        },
        (res) => res.on("data", (chunk: Buffer) => chunk.includes("event: token") && (req.destroy(), resolve())),
      );
      req.on("error", reject);
      req.end(JSON.stringify({ content: "refunds" }));
    });

    await expect.poll(() => model.signals[0]?.aborted).toBe(true);
    await expect
      .poll(async () =>
        (await db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(asc(messages.createdAt))).map((m) => m.status),
      )
      .toEqual(["complete", "interrupted"]);
    server.close();
  });

  it("refuses with a normal error before streaming: no model, no permission, someone else's conversation", async () => {
    const { owner, orgId, base } = await setup();
    const app = appWith(createFakeChat());
    const id = await startConversation(app, owner.token, base);

    expect((await ask(appWith(), owner.token, `${base}/${id}`, "q")).res.status).toBe(503);
    const viewer = await addMember(orgId, "Viewer");
    expect((await request(app).post(base).set(as(viewer.token)).send({})).status).toBe(403);
    const colleague = await addMember(orgId, "Member");
    expect((await ask(app, colleague.token, `${base}/${id}`, "q")).res.status).toBe(404);
    expect((await request(app).get(`${base}/${id}`).set(as(colleague.token))).status).toBe(404);
    expect((await request(app).get(base).set(as(colleague.token))).body.data.conversations).toEqual([]);
    expect((await ask(app, owner.token, `${base}/${id}`, " ")).res.status).toBe(422);
  });

  it("cannot start a conversation in a workspace the person cannot see", async () => {
    const { orgId, hidden, base } = await setup();
    const colleague = await addMember(orgId, "Member");
    const res = await request(appWith(createFakeChat())).post(base).set(as(colleague.token)).send({ workspaceId: hidden.id });
    expect([res.status, res.body.error.code]).toEqual([404, "WORKSPACE_NOT_FOUND"]);
  });
});

describe("citations later", () => {
  it("hide their source once the person can no longer see it, or the document is gone", async () => {
    const { owner, orgId, open, base } = await setup();
    const colleague = await addMember(orgId, "Member");
    const doc = await addDocument(open, owner.userId, "Refunds take five days.");
    const app = appWith(createFakeChat(["Five days [1]."]));
    const id = await startConversation(app, colleague.token, base);
    await ask(app, colleague.token, `${base}/${id}`, "refunds?");
    const sourceOf = async () =>
      (await request(app).get(`${base}/${id}`).set(as(colleague.token))).body.data.messages[1].citations[0].source;

    expect((await sourceOf()).text).toBe("Refunds take five days.");

    await db.update(workspaces).set({ visibility: "private" }).where(eq(workspaces.id, open.id));
    expect(await sourceOf()).toBeNull();

    await db.update(workspaces).set({ visibility: "organization" }).where(eq(workspaces.id, open.id));
    await deleteDocument({ db, storage }, open.id, doc.id, null);
    expect(await sourceOf()).toBeNull();
    expect(await db.select().from(documents).where(eq(documents.id, doc.id))).toEqual([]);
    expect((await db.select().from(citations)).some((c) => c.chunkId === null)).toBe(true);
  });
});

const form = { conditions: [], table: "T1", column: null, filters: [], groupBy: null, limit: null };
// Plans a calculation when asked to fill in the form, and answers from it otherwise.
function createPlanner(plan: object | string, answer = ["The total is $45,150 [1]."]) {
  const chat = createFakeChat(answer);
  return {
    ...chat,
    async *stream(request: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent> {
      if (!request.system.startsWith("You decide whether")) return yield* chat.stream(request, signal);
      chat.requests.push(request);
      yield { type: "text", text: typeof plan === "string" ? plan : JSON.stringify(plan) };
      yield { type: "usage", inputTokens: 1000, outputTokens: 5 };
    },
  };
}

describe("a question about a whole spreadsheet", () => {
  const rows = Array.from({ length: 300 }, (_, i) => `Refund number ${i + 1},${i % 2 ? "Accra" : "Tema"},$${i + 1}.00`);
  async function withSheet() {
    const found = await setup();
    const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, found.hidden, found.owner.userId, {
      name: "refunds.csv",
      content: Buffer.from(`Refund,Town,Amount\n${rows.join("\n")}`),
    });
    await processDocument({ db, storage, embedder }, doc.id);
    return { ...found, doc };
  }

  it("works it out from every row, cites it and keeps how it was done", async () => {
    const { owner, base, doc } = await withSheet();
    const model = createPlanner({ ...form, operation: "sum", column: "Amount" });
    const app = appWith(model);
    const id = await startConversation(app, owner.token, base);
    const { events: stream } = await ask(app, owner.token, `${base}/${id}`, "What do refunds come to?");

    const [plan, asked, check] = model.requests;
    expect(plan!.messages.at(-1)!.text).toContain('- "Town" (text): only "Tema", "Accra"');
    expect(plan!.messages.at(-1)!.text).toContain("300 rows");
    expect(asked!.messages.at(-1)!.text).toContain("Result: $45,150");
    expect(check!.messages.at(-1)!.text).toContain("Result: $45,150");
    expect(stream[0]!.data[0]).toMatchObject({ number: 1, section: "worked out by Atlas from every row", document: { id: doc.id } });

    const { body } = await request(app).get(`${base}/${id}`).set(as(owner.token));
    const [citation] = body.data.messages[1].citations;
    expect(citation.source).toMatchObject({ document: { id: doc.id }, calculation: { what: "Total of Amount", result: ["$45,150"], used: 300, of: 300, leftOut: [] } });
    const [saved] = await db.select().from(messages).where(eq(messages.id, stream.at(-1)!.data.messageId));
    expect(saved!.inputTokens).toBe(1150); // the answer, its plan and its check

    // Deleting the document deletes the rows quoted from it.
    await deleteDocument({ db, storage }, doc.workspaceId, doc.id, null);
    expect(await db.select().from(calculations).where(eq(calculations.messageId, saved!.id))).toHaveLength(0);
  });

  it("still answers when the plan makes no sense or can't be run", async () => {
    const { owner, base } = await withSheet();
    for (const plan of [
      "not json",
      { ...form, operation: "none" },
      { ...form, operation: "sum", table: "T9", column: "Amount" },
      { ...form, operation: "sum", column: "Town" },
      { ...form, operation: "sum", column: "Amount", conditions: ["in Tema"] }, // without its filter
      { ...form, operation: "drop table" },
    ]) {
      const model = createPlanner(plan, ["I can see some refunds [1]."]);
      const app = appWith(model);
      const id = await startConversation(app, owner.token, base);
      const { events: stream } = await ask(app, owner.token, `${base}/${id}`, "What do refunds come to?");
      expect(stream.at(-1)).toMatchObject({ event: "done", data: { status: "complete" } });
      expect(stream[0]!.data[0].section).toMatch(/^Rows \d+–\d+ of 301$/);
    }
  });

  it("reads only tables the person can see", async () => {
    const { owner, orgId, doc } = await withSheet();
    const colleague = await addMember(orgId, "Member");
    const [chunk] = await db.select().from(documentChunks).where(eq(documentChunks.documentId, doc.id)).limit(1);
    const as = (userId: string) => ({ viewer: { organizationId: orgId, userId, permissions: new Set<string>() } }) as never;
    expect(await findTables(db, as(colleague.userId), [chunk!.id])).toEqual([]);
    const [table] = await findTables(db, as(owner.userId), [chunk!.id]);
    expect(table!.rows.map((r) => r.n)).toEqual(Array.from({ length: 300 }, (_, i) => i + 2));
  });
});
