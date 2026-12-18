import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { config } from "../config.js";
import { createApp } from "../app.js";
import type { DocumentQueue } from "../infra/documentQueue.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "../db/client.js";
import { documents, workspaces } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { assertDatabaseReady, expectPgError } from "../test/integration.js";
import { testAuthConfig } from "../test/auth.js";
import { createMemoryStorage } from "../test/storage.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { uploadDocument } from "./documents.service.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const storage = createMemoryStorage();
const documentQueue = { add: vi.fn<DocumentQueue["add"]>(async () => undefined) };
const app = createApp({ documentQueue, auth: testAuthConfig, rateLimiter: noopRateLimiter, pgPool: pool, redis, storage });
const { orgOwnedByNewUser, addMember, cleanup } = tenantFixtures(db);

async function setup(visibility: "organization" | "private" = "organization") {
  const { owner, orgId } = await orgOwnedByNewUser();
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Docs", visibility });
  return { owner, orgId, workspace, base: `/api/v1/organizations/${orgId}/workspaces/${workspace.id}/documents` };
}

const upload = (token: string, base: string, name = "notes.txt", content: Buffer | string = "hello") =>
  request(app)
    .post(base)
    .set("Authorization", `Bearer ${token}`)
    .set("Content-Type", "application/octet-stream")
    .set("X-File-Name", encodeURIComponent(name))
    .send(Buffer.from(content as string));
const get = (token: string, url: string) => request(app).get(url).set("Authorization", `Bearer ${token}`);
const del = (token: string, url: string) => request(app).delete(url).set("Authorization", `Bearer ${token}`);
const filesIn = (workspaceId: string) => [...storage.files.keys()].filter((k) => k.includes(workspaceId));

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("uploading", () => {
  it("stores the file and its record, and can be listed, read and downloaded", async () => {
    const { owner, orgId, workspace, base } = await setup();

    const res = await upload(owner.token, base, "résumé 株.txt", "héllo");

    expect(res.status).toBe(201);
    const doc = res.body.data.document;
    expect(doc).toEqual({
      id: expect.any(String),
      name: "résumé 株.txt",
      mimeType: "text/plain",
      sizeBytes: 6,
      status: "uploaded",
      failureReason: null,
      origin: "upload",
      uploadedBy: owner.userId,
      createdAt: expect.any(String),
      outdated: false,
      rereading: false,
      rereadFailed: false,
    });
    expect(documentQueue.add).toHaveBeenCalledWith(doc.id);
    expect(filesIn(workspace.id)).toEqual([`${orgId}/${workspace.id}/${doc.id}`]);

    expect((await get(owner.token, base)).body.data.documents).toEqual([doc]);
    expect((await get(owner.token, `${base}/${doc.id}`)).body.data.document).toEqual(doc);

    const file = await get(owner.token, `${base}/${doc.id}/content`);
    expect(file.status).toBe(200);
    expect(file.text).toBe("héllo");
    expect(file.headers["content-type"]).toContain("text/plain");
    expect(file.headers["content-disposition"]).toContain("attachment");
    expect(file.headers["content-disposition"]).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%A0%AA.txt");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("refuses bad files without storing anything", async () => {
    const { owner, workspace, base } = await setup();
    const cases: [request.Response, number, string][] = [
      [await upload(owner.token, base, "a.exe"), 415, "UNSUPPORTED_FILE_TYPE"],
      [await upload(owner.token, base, "a.pdf", "MZ not a pdf"), 422, "FILE_CONTENT_MISMATCH"],
      [await upload(owner.token, base, "../a.txt"), 422, "INVALID_FILE_NAME"],
      [await upload(owner.token, base, "a.txt", ""), 422, "FILE_MISSING"],
      [await upload(owner.token, base, "a.txt", Buffer.alloc(20 * 1024 * 1024 + 1, "a")), 413, "PAYLOAD_TOO_LARGE"],
    ];
    for (const [res, status, code] of cases) {
      expect([res.status, res.body.error.code]).toEqual([status, code]);
    }
    const asJson = await request(app)
      .post(base)
      .set("Authorization", `Bearer ${owner.token}`)
      .set("X-File-Name", "a.txt")
      .send({ some: "json" });
    expect(asJson.body.error.code).toBe("FILE_MISSING");
    expect(filesIn(workspace.id)).toEqual([]);
  });

  it("keeps one copy of the same content per workspace, even with simultaneous uploads", async () => {
    const { owner, workspace, base } = await setup();

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) => upload(owner.token, base, `copy${i}.txt`, "same")),
    );

    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(filesIn(workspace.id)).toHaveLength(1);
    // another workspace may have its own copy
    const other = await setup();
    expect((await upload(other.owner.token, other.base, "a.txt", "same")).status).toBe(201);
  });

  it("refuses an archived workspace, but its documents stay readable", async () => {
    const { owner, workspace, base } = await setup();
    const kept = (await upload(owner.token, base)).body.data.document.id as string;
    await db.update(workspaces).set({ archivedAt: new Date() }).where(eq(workspaces.id, workspace.id));

    const res = await upload(owner.token, base, "b.txt", "new");

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("WORKSPACE_ARCHIVED");
    // Nothing leaves it either, until it is restored.
    const removed = await request(app).delete(`${base}/${kept}`).set("Authorization", `Bearer ${owner.token}`);
    expect(removed.status).toBe(409);
    expect(removed.body.error.code).toBe("WORKSPACE_ARCHIVED");
    expect((await get(owner.token, base)).body.data.documents).toHaveLength(1);
  });
});

describe("when one of the two stores fails", () => {
  it("saves no record if the file cannot be stored", async () => {
    const { owner, base } = await setup();
    const put = vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("storage down"));
    expect((await upload(owner.token, base)).status).toBe(500);
    put.mockRestore();
    expect((await get(owner.token, base)).body.data.documents).toEqual([]);
  });

  it("accepts the upload even if the queue is down", async () => {
    const { owner, base } = await setup();
    documentQueue.add.mockRejectedValueOnce(new Error("redis down"));
    expect((await upload(owner.token, base)).status).toBe(201);
  });

  it("does not wait for a queue that hangs", async () => {
    const { owner, base } = await setup();
    documentQueue.add.mockReturnValueOnce(new Promise(() => undefined));
    expect((await upload(owner.token, base)).status).toBe(201);
  });

  it("removes the file again if the record cannot be saved", async () => {
    const { workspace } = await setup();
    const nobody = crypto.randomUUID(); // violates the uploaded_by foreign key
    const code = await expectPgError(() =>
      uploadDocument({ db, storage, documentQueue }, workspace, nobody, { name: "a.txt", content: Buffer.from("x") }),
    );
    expect(code).toBe("23503");
    expect(filesIn(workspace.id)).toEqual([]);
  });

  it("still deletes the document for users if its file cannot be removed", async () => {
    const { owner, base } = await setup();
    const id = (await upload(owner.token, base)).body.data.document.id;
    const remove = vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("storage down"));
    expect((await del(owner.token, `${base}/${id}`)).status).toBe(204);
    remove.mockRestore();
    expect((await get(owner.token, `${base}/${id}`)).status).toBe(404);
  });
});

describe("permissions", () => {
  it.each([
    ["Admin", 201, 204],
    ["Developer", 201, 403],
    ["Member", 403, 403],
    ["Viewer", 403, 403],
  ])("%s: upload %i, delete %i, and everyone can read", async (role, uploadStatus, deleteStatus) => {
    const { owner, orgId, workspace, base } = await setup();
    const user = await addMember(orgId, role);
    const id = (await upload(owner.token, base)).body.data.document.id;

    expect((await get(user.token, `${base}/${id}/content`)).text).toBe("hello");
    expect((await upload(user.token, base, "mine.txt", "mine")).status).toBe(uploadStatus);
    expect((await del(user.token, `${base}/${id}`)).status).toBe(deleteStatus);
    expect(filesIn(workspace.id).some((k) => k.endsWith(id))).toBe(deleteStatus === 403);
  });
});

describe("isolation", () => {
  it("hides a private workspace's documents from other members of the organization", async () => {
    const { owner, orgId, base } = await setup("private");
    const id = (await upload(owner.token, base)).body.data.document.id;
    const colleague = await addMember(orgId, "Developer");

    for (const url of [base, `${base}/${id}`, `${base}/${id}/content`]) {
      expect((await get(colleague.token, url)).status, url).toBe(404);
    }
    expect((await upload(colleague.token, base, "b.txt", "b")).status).toBe(404);
  });

  it("cannot reach a document through another workspace or organization", async () => {
    const a = await setup();
    const b = await setup();
    const id = (await upload(b.owner.token, b.base)).body.data.document.id;
    const sibling = await createWorkspace(db, b.orgId, b.owner.userId, { name: "Other", visibility: "organization" });
    const siblingBase = b.base.replace(b.workspace.id, sibling.id);

    for (const [token, base] of [
      [a.owner.token, a.base],
      [a.owner.token, b.base],
      [b.owner.token, siblingBase],
    ] as const) {
      expect((await get(token, `${base}/${id}/content`)).status).toBe(404);
      expect((await del(token, `${base}/${id}`)).status).toBe(404);
    }
    expect((await get(b.owner.token, `${b.base}/nope`)).status).toBe(404);
    expect(await db.select().from(documents).where(eq(documents.id, id))).toHaveLength(1);
  });
});
