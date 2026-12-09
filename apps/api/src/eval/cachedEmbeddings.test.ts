import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeEmbeddings } from "../test/embeddings.js";
import { cacheEmbeddings } from "./cachedEmbeddings.js";

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true }))));

describe("cached embeddings", () => {
  it("embeds each text once, across runs, and keeps the order of the request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-eval-"));
    dirs.push(dir);
    const file = join(dir, "cache.jsonl");
    const inner = createFakeEmbeddings();
    const first = await cacheEmbeddings(inner, file);

    const a = await first.embedDocuments([{ title: "t", text: "a" }, { title: "t", text: "b" }]);
    const again = await first.embedDocuments([{ title: "t", text: "b" }, { title: null, text: "c" }, { title: "t", text: "a" }]);
    expect(again[0]).toEqual(a[1]);
    expect(again[2]).toEqual(a[0]);
    expect(first.misses()).toBe(3);

    const second = await cacheEmbeddings(inner, file); // a new run reads the file
    await second.embedQuery("q");
    await second.embedQuery("q");
    expect(await second.embedDocuments([{ title: null, text: "c" }])).toEqual([again[1]]);
    expect(second.misses()).toBe(1);
    expect(inner.calls.flat().map((item) => item.text)).toEqual(["a", "b", "c"]); // nothing twice
  });

  it("never hands one model's vectors to another", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-eval-"));
    dirs.push(dir);
    const file = join(dir, "cache.jsonl");
    await (await cacheEmbeddings(createFakeEmbeddings(), file)).embedDocuments([{ title: null, text: "a" }]);

    const other = { ...createFakeEmbeddings(), model: "other" };
    const cached = await cacheEmbeddings(other, file);
    await cached.embedDocuments([{ title: null, text: "a" }]);
    expect(cached.misses()).toBe(1);
  });
});
