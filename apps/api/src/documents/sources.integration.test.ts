import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { documentChunks, documents } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { uploadDocument } from "./documents.service.js";
import { processDocument } from "../ingestion/processDocument.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createFakeEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const embedder = createFakeEmbeddings();
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const app = createApp({ auth: testAuthConfig, pgPool: pool, redis, storage, documentQueue: noopDocumentQueue, rateLimiter: noopRateLimiter, embedder });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

// Long enough sections that the document is cut into several passages.
const section = (title: string, sentence: string) => `# ${title}\n\n${Array.from({ length: 60 }, () => sentence).join(" ")}`;
const HANDBOOK = [
  section("Refunds", "Refunds are approved by finance within five days."),
  section("Holidays", "Everyone has twenty-five days of holiday a year."),
].join("\n\n");

async function setup() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const open = await createWorkspace(db, orgId, owner.userId, { name: "Policies", visibility: "organization" });
  const hidden = await createWorkspace(db, orgId, owner.userId, { name: "Board", visibility: "private" });
  const colleague = await addMember(orgId, "Member");
  const add = async (workspace: typeof open) => {
    const doc = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, workspace, owner.userId, {
      name: `${crypto.randomUUID()}.md`,
      content: Buffer.from(HANDBOOK),
    });
    await processDocument({ db, storage, embedder }, doc.id);
    const chunks = await db.select().from(documentChunks).where(eq(documentChunks.documentId, doc.id)).orderBy(asc(documentChunks.position));
    return { doc, chunks };
  };
  return { owner, orgId, open, hidden, colleague, add };
}

const open = (token: string, orgId: string, chunkId: string) =>
  request(app).get(`/api/v1/organizations/${orgId}/sources/${chunkId}`).set("Authorization", `Bearer ${token}`);

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("opening a cited source", () => {
  it("returns the document and all its passages in order, for the viewer to place the cited one", async () => {
    const { owner, orgId, open: policies, add } = await setup();
    const { doc, chunks } = await add(policies);
    expect(chunks.length).toBeGreaterThan(1);
    const cited = chunks.at(-1)!;

    const res = await open(owner.token, orgId, cited.id);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body.data).toEqual({
      chunkId: cited.id,
      citedIds: [cited.id],
      document: { id: doc.id, name: doc.name, mimeType: "text/markdown", workspace: { id: policies.id, name: "Policies" } },
      passages: chunks.map((c) => ({ id: c.id, position: c.position, section: c.section, page: c.page, content: c.content })),
    });
  });

  it("answers 404 for a private workspace the person isn't in, the same as for nothing at all", async () => {
    const { owner, orgId, hidden, colleague, add } = await setup();
    const { chunks } = await add(hidden);

    expect((await open(owner.token, orgId, chunks[0]!.id)).status).toBe(200);
    const refused = await open(colleague.token, orgId, chunks[0]!.id);
    expect(refused.status).toBe(404);
    expect(refused.body.error.code).toBe("SOURCE_NOT_FOUND");
    expect((await open(colleague.token, orgId, crypto.randomUUID())).body.error.code).toBe("SOURCE_NOT_FOUND");
    expect((await open(colleague.token, orgId, "not-a-uuid")).status).toBe(404);
  });

  it("never opens another organization's passage", async () => {
    const first = await setup();
    const { chunks } = await first.add(first.open);
    const other = await orgOwnedByNewUser("Other");
    expect((await open(other.owner.token, other.orgId, chunks[0]!.id)).status).toBe(404);
    // Nor through the first organization's address: to a non-member it doesn't exist.
    expect((await open(other.owner.token, first.orgId, chunks[0]!.id)).status).toBe(404);
  });
});

// From the Documents page (ADR-073): the same viewer, keyed by document within its workspace.
const openFromList = (token: string, orgId: string, workspaceId: string, documentId: string) =>
  request(app).get(`/api/v1/organizations/${orgId}/workspaces/${workspaceId}/documents/${documentId}/passages`).set("Authorization", `Bearer ${token}`);

describe("opening a document from its workspace", () => {
  it("returns the document and all its passages in order, with nothing cited", async () => {
    const { orgId, open: policies, colleague, add } = await setup();
    const { doc, chunks } = await add(policies);

    // A plain member of the organization can open what's in a workspace open to everyone.
    const res = await openFromList(colleague.token, orgId, policies.id, doc.id);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body.data).toEqual({
      chunkId: null,
      citedIds: [],
      document: { id: doc.id, name: doc.name, mimeType: "text/markdown", workspace: { id: policies.id, name: "Policies" } },
      passages: chunks.map((c) => ({ id: c.id, position: c.position, section: c.section, page: c.page, content: c.content })),
    });
  });

  it("answers 404 for a private workspace the person isn't in, the same as for nothing at all", async () => {
    const { owner, orgId, hidden, colleague, add } = await setup();
    const { doc } = await add(hidden);

    expect((await openFromList(owner.token, orgId, hidden.id, doc.id)).status).toBe(200);
    const refused = await openFromList(colleague.token, orgId, hidden.id, doc.id);
    expect(refused.status).toBe(404);
    expect(refused.body.error.code).toBe("WORKSPACE_NOT_FOUND");
    const missing = await openFromList(colleague.token, orgId, crypto.randomUUID(), doc.id);
    expect(missing.body.error.code).toBe("WORKSPACE_NOT_FOUND");
  });

  it("never opens a document through another workspace's address", async () => {
    const { orgId, open: policies, hidden, colleague, add } = await setup();
    const { doc } = await add(hidden);
    // The colleague can see Policies, but the document is in Board: it isn't in Policies.
    const res = await openFromList(colleague.token, orgId, policies.id, doc.id);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("DOCUMENT_NOT_FOUND");
    expect((await openFromList(colleague.token, orgId, policies.id, crypto.randomUUID())).status).toBe(404);
    expect((await openFromList(colleague.token, orgId, policies.id, "not-a-uuid")).status).toBe(404);
  });

  it("never opens another organization's document", async () => {
    const first = await setup();
    const { doc } = await first.add(first.open);
    const other = await orgOwnedByNewUser("Other");
    const theirs = await createWorkspace(db, other.orgId, other.owner.userId, { name: "Theirs", visibility: "organization" });
    // Through their own organization and workspace: the document isn't there.
    expect((await openFromList(other.owner.token, other.orgId, theirs.id, doc.id)).status).toBe(404);
    // Through the first organization's address: to a non-member it doesn't exist.
    expect((await openFromList(other.owner.token, first.orgId, first.open.id, doc.id)).status).toBe(404);
  });

  it("refuses a document Atlas hasn't read yet, or couldn't read, and says why", async () => {
    const { owner, orgId, open: policies } = await setup();
    const waiting = await uploadDocument({ db, storage, documentQueue: noopDocumentQueue }, policies, owner.userId, {
      name: `${crypto.randomUUID()}.md`,
      content: Buffer.from(HANDBOOK),
    });
    const res = await openFromList(owner.token, orgId, policies.id, waiting.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("DOCUMENT_NOT_READY");

    await db.update(documents).set({ status: "failed", failureReason: "processing_error" }).where(eq(documents.id, waiting.id));
    expect((await openFromList(owner.token, orgId, policies.id, waiting.id)).body.error.code).toBe("DOCUMENT_NOT_READY");
  });

  it("needs a signed-in member", async () => {
    const { orgId, open: policies, add } = await setup();
    const { doc } = await add(policies);
    const res = await request(app).get(`/api/v1/organizations/${orgId}/workspaces/${policies.id}/documents/${doc.id}/passages`);
    expect(res.status).toBe(401);
  });
});
