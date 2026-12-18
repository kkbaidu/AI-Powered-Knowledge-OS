import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { documentChunks } from "../db/schema/index.js";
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
