import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { Queue } from "bullmq";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { documentChunks, documents } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { deleteDocument, uploadDocument } from "../documents/documents.service.js";
import { createDocumentQueue } from "../infra/documentQueue.js";
import { createPostgresPool } from "../infra/postgres.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { pdf, SCAN } from "../test/files.js";
import { assertDatabaseReady, expectPgError, unique } from "../test/integration.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createFakeEmbeddings, fakeVector } from "../test/embeddings.js";
import { createFakeImageReader } from "../test/imageReader.js";
import { createFakePageReader } from "../test/pageReader.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { createDocumentWorker } from "./documentWorker.js";
import { UnprocessableFileError } from "./extract.js";
import { MAX_ATTEMPTS, processDocument } from "./processDocument.js";
import { sweepUnfinished } from "./sweep.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const storage = createMemoryStorage();
const embedder = createFakeEmbeddings();
const { orgOwnedByNewUser, cleanup } = tenantFixtures(db);

async function uploaded(name = "notes.md", content: Buffer | string = "# Auth\n\nUses PKCE.") {
  const { owner, orgId } = await orgOwnedByNewUser();
  const workspace = await createWorkspace(db, orgId, owner.userId, { name: "Docs", visibility: "organization" });
  const deps = { db, storage, documentQueue: noopDocumentQueue };
  return uploadDocument(deps, workspace, owner.userId, { name, content: Buffer.from(content as string) });
}
const load = async (id: string) => (await db.select().from(documents).where(eq(documents.id, id)))[0];
const chunksOf = (id: string) =>
  db.select().from(documentChunks).where(eq(documentChunks.documentId, id)).orderBy(asc(documentChunks.position));

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("processDocument", () => {
  it("turns a file into chunks, and running it again changes nothing", async () => {
    const doc = await uploaded("a.pdf", pdf("Hello from page one"));

    await processDocument({ db, storage, embedder }, doc.id);
    await processDocument({ db, storage, embedder }, doc.id);

    expect(await load(doc.id)).toMatchObject({
      status: "ready",
      failureReason: null,
      processingAttempts: 1,
      embeddingModel: "fake",
    });
    const chunks = await chunksOf(doc.id);
    expect(chunks).toMatchObject([{ content: "Hello from page one", page: 1, position: 0, workspaceId: doc.workspaceId }]);
    // Postgres stores 32-bit floats, so the vector comes back very close, not identical.
    chunks[0]!.embedding.forEach((v, i) => expect(v).toBeCloseTo(fakeVector("Hello from page one")[i]!, 6));
  });

  it("tells the embedding model which document and heading each chunk comes from", async () => {
    const doc = await uploaded("guide.md", "intro\n\n# Auth\n## OAuth\nUses PKCE.");
    embedder.calls.length = 0;
    await processDocument({ db, storage, embedder }, doc.id);
    expect(embedder.calls[0]!.map((c) => c.title)).toEqual(["guide.md", "guide.md > Auth > OAuth"]);
  });

  it("retries when embedding fails, and saves no chunks without vectors", async () => {
    const doc = await uploaded();
    const down = { ...embedder, embedDocuments: () => Promise.reject(new Error("gemini down")) };

    await expect(processDocument({ db, storage, embedder: down }, doc.id)).rejects.toThrow("gemini down");
    expect(await chunksOf(doc.id)).toEqual([]);
    expect((await load(doc.id))!.status).toBe("processing");

    await processDocument({ db, storage, embedder }, doc.id);
    expect((await load(doc.id))!.status).toBe("ready");
  });

  it("fails a file that can never work at once, with a reason", async () => {
    const doc = await uploaded("a.pdf", "%PDF-1.4 junk");
    await processDocument({ db, storage, embedder }, doc.id);
    expect(await load(doc.id)).toMatchObject({
      status: "failed",
      failureReason: "unreadable_file",
      processingAttempts: 1,
    });
  });

  it("asks for a retry when the problem may pass, and gives up after the last attempt", async () => {
    const doc = await uploaded();
    const extract = vi.fn().mockRejectedValue(new Error("down"));

    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await expect(processDocument({ db, storage, embedder, extract }, doc.id)).rejects.toThrow("down");
      expect((await load(doc.id))!.status).toBe("processing");
    }
    await processDocument({ db, storage, embedder, extract }, doc.id);
    expect(await load(doc.id)).toMatchObject({ status: "failed", failureReason: "processing_error" });
  });

  it("gives up on a file whose attempts all crashed the worker, without opening it again", async () => {
    const doc = await uploaded();
    await db
      .update(documents)
      .set({ status: "processing", processingAttempts: MAX_ATTEMPTS })
      .where(eq(documents.id, doc.id));
    const extract = vi.fn();

    await processDocument({ db, storage, embedder, extract }, doc.id);

    expect(extract).not.toHaveBeenCalled();
    expect((await load(doc.id))!.status).toBe("failed");
  });

  it.each([
    ["result", async () => ({ blocks: [{ text: "old" }], scanned: [] })],
    ["failure", async () => Promise.reject(new UnprocessableFileError("no_text"))],
  ])("ignores the late %s of a worker that was replaced", async (_label, lateOutcome) => {
    const doc = await uploaded();
    // While the first worker is busy, a second one takes the document over and is still running.
    let finishSecond = () => {};
    let second = Promise.resolve();
    await processDocument(
      {
        db,
        storage,
        embedder,
        extract: async () => {
          await new Promise<void>((secondIsRunning) => {
            second = processDocument(
              {
                db,
                storage,
                embedder,
                extract: () =>
                  new Promise((resolve) => {
                    finishSecond = () => resolve({ blocks: [{ text: "new" }], scanned: [] });
                    secondIsRunning();
                  }),
              },
              doc.id,
            );
          });
          return lateOutcome();
        },
      },
      doc.id,
    );
    expect((await load(doc.id))!.status).toBe("processing");

    finishSecond();
    await second;
    expect((await load(doc.id))!.status).toBe("ready");
    expect((await chunksOf(doc.id)).map((c) => c.content)).toEqual(["new"]);
  });

  it("saves nothing for a document deleted while it was being processed", async () => {
    const doc = await uploaded();
    const extract = async () => {
      await deleteDocument({ db, storage }, doc.workspaceId, doc.id, null);
      return { blocks: [{ text: "x" }], scanned: [] };
    };
    await processDocument({ db, storage, embedder, extract }, doc.id);
    expect(await chunksOf(doc.id)).toEqual([]);
  });
});

describe("scanned PDF pages", () => {
  const scan = (...pages: string[]) => uploaded("scan.pdf", pdf(...pages));

  it("reads pages without text from their images, in page order, with their page numbers", async () => {
    const doc = await scan("A page of real text, typed and saved as PDF", SCAN, "Another page of real text, typed and saved");
    const pageReader = createFakePageReader();
    await processDocument({ db, storage, embedder, pageReader }, doc.id);

    expect(await load(doc.id)).toMatchObject({ status: "ready" });
    expect(pageReader.calls).toEqual([1]); // one batch, of one page
    // Short pages share a chunk, as they do in any PDF; the read page sits in its place.
    expect((await chunksOf(doc.id)).map((c) => c.content).join("\n\n")).toBe(
      ["A page of real text, typed and saved as PDF", "Read from the image: page 1 of 1", "Another page of real text, typed and saved"].join("\n\n"),
    );
  });

  it("reads a whole scan in batches of 10 pages", async () => {
    const doc = await scan(...Array<string>(23).fill(SCAN));
    const pageReader = createFakePageReader();
    await processDocument({ db, storage, embedder, pageReader }, doc.id);
    expect(pageReader.calls).toEqual([10, 10, 3]);
    const text = (await chunksOf(doc.id)).map((c) => c.content).join("\n\n");
    expect(text.match(/Read from the image/g)).toHaveLength(23);
  });

  it("without a page reader, keeps the text pages, and fails a scan with nothing else", async () => {
    const mixed = await scan("A page of real text, typed and saved as PDF", SCAN);
    await processDocument({ db, storage, embedder }, mixed.id);
    expect((await chunksOf(mixed.id)).map((c) => c.content)).toEqual(["A page of real text, typed and saved as PDF"]);

    const only = await scan(SCAN);
    await processDocument({ db, storage, embedder }, only.id);
    expect(await load(only.id)).toMatchObject({ status: "failed", failureReason: "no_text" });
  });

  it("leaves blank pages alone, fails a scan with nothing legible, and one with more pages than it will read", async () => {
    const report = await scan("A page of real text, typed and saved as PDF", "", "x");
    const untouched = createFakePageReader();
    await processDocument({ db, storage, embedder, pageReader: untouched }, report.id);
    expect(untouched.calls).toEqual([]); // a blank page and a short one have no image to read
    expect((await chunksOf(report.id)).map((c) => c.content)).toEqual(["A page of real text, typed and saved as PDF\n\nx"]);

    const blank = await scan(SCAN, SCAN);
    await processDocument({ db, storage, embedder, pageReader: createFakePageReader(() => "") }, blank.id);
    expect(await load(blank.id)).toMatchObject({ status: "failed", failureReason: "no_text" });

    const long = await scan(...Array<string>(101).fill(SCAN));
    const pageReader = createFakePageReader();
    await processDocument({ db, storage, embedder, pageReader }, long.id);
    expect(await load(long.id)).toMatchObject({ status: "failed", failureReason: "too_many_scanned_pages" });
    expect(pageReader.calls).toEqual([]);
  });

  it("tries again when reading the pages fails", async () => {
    const doc = await scan(SCAN);
    const failing = createFakePageReader(() => {
      throw new Error("model unavailable");
    });
    await expect(processDocument({ db, storage, embedder, pageReader: failing }, doc.id)).rejects.toThrow("model unavailable");
    expect(await load(doc.id)).toMatchObject({ status: "processing" });
    expect(await chunksOf(doc.id)).toEqual([]);
  });
});

describe("images", () => {
  const PNG = Buffer.from("\x89PNG\r\n\x1a\nnot really pixels", "latin1");

  it("reads an image into passages of what it shows and the words in it, without the extraction process", async () => {
    const doc = await uploaded("board.png", PNG);
    expect(doc.mimeType).toBe("image/png");
    const imageReader = createFakeImageReader();
    const extract = vi.fn();
    await processDocument({ db, storage, embedder, imageReader, extract }, doc.id);

    expect(await load(doc.id)).toMatchObject({ status: "ready", failureReason: null });
    expect(imageReader.calls).toEqual(["image/png"]);
    expect(extract).not.toHaveBeenCalled(); // nothing decodes the image here
    const chunks = await chunksOf(doc.id);
    expect(chunks.map((c) => [c.section, c.content])).toEqual([
      ["What the image shows", "Whiteboard. A whiteboard with a launch plan."],
      ["Text in the image", "Launch on 3 March\n\nOwner: Ama"],
    ]);
    expect(chunks.every((c) => c.page === null)).toBe(true);
  });

  it("fails an image with nothing to read, or when no reader is set up; tries again when reading fails", async () => {
    const empty = await uploaded("blank.png", PNG);
    await processDocument({ db, storage, embedder, imageReader: createFakeImageReader({ kind: "other", text: "", description: "" }) }, empty.id);
    expect(await load(empty.id)).toMatchObject({ status: "failed", failureReason: "no_text" });

    const unread = await uploaded("photo.png", PNG);
    await processDocument({ db, storage, embedder }, unread.id);
    expect(await load(unread.id)).toMatchObject({ status: "failed", failureReason: "unreadable_file" });

    const later = await uploaded("chart.png", PNG);
    const failing = { model: "fake", read: () => Promise.reject(new Error("model unavailable")) };
    await expect(processDocument({ db, storage, embedder, imageReader: failing }, later.id)).rejects.toThrow("model unavailable");
    expect(await load(later.id)).toMatchObject({ status: "processing" });
  });
});

describe("document_chunks", () => {
  it("go away with their document, and cannot claim another workspace", async () => {
    const doc = await uploaded();
    const other = await uploaded();
    await processDocument({ db, storage, embedder }, doc.id);
    const [chunk] = await chunksOf(doc.id);

    const move = db.update(documentChunks).set({ workspaceId: other.workspaceId });
    expect(await expectPgError(async () => move.where(eq(documentChunks.id, chunk!.id)))).toBe("23503");

    await deleteDocument({ db, storage }, doc.workspaceId, doc.id, null);
    expect(await chunksOf(doc.id)).toEqual([]);
  });
});

describe("queue, worker and sweep (real Redis)", () => {
  it("retries through the queue until the document is ready", async () => {
    const name = unique("test-documents");
    const queue = createDocumentQueue(config.redis, name);
    const doc = await uploaded();
    const extract = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue({ blocks: [{ text: "ok" }], scanned: [] });
    const worker = createDocumentWorker(config.redis, { db, storage, embedder, extract }, { name, retryDelaysMs: [50] });

    await queue.add(doc.id);
    await vi.waitFor(async () => expect((await load(doc.id))!.status).toBe("ready"), { timeout: 10_000, interval: 50 });

    expect((await load(doc.id))!.processingAttempts).toBe(2);
    await worker.close();
    await queue.close();
  });

  it("queues forgotten documents once, and leaves recent and finished ones alone", async () => {
    const name = unique("test-documents");
    const queue = createDocumentQueue(config.redis, name);
    const raw = new Queue(name, { connection: config.redis });
    const [lost, recent, finished] = [await uploaded(), await uploaded(), await uploaded()];
    const longAgo = new Date(Date.now() - 3_600_000);
    await db.update(documents).set({ updatedAt: longAgo }).where(eq(documents.id, lost.id));
    await db.update(documents).set({ updatedAt: longAgo, status: "ready" }).where(eq(documents.id, finished.id));

    await sweepUnfinished(db, queue);
    await sweepUnfinished(db, queue);

    const ids = (await raw.getWaiting()).map((job) => job.id);
    expect(ids.filter((id) => id === lost.id)).toHaveLength(1);
    expect(ids).not.toContain(recent.id);
    expect(ids).not.toContain(finished.id);
    await raw.obliterate({ force: true });
    await raw.close();
    await queue.close();
  });
});
