import { describe, it, expect, beforeAll } from "vitest";
import { buffer } from "node:stream/consumers";
import { config } from "../config.js";
import { unique } from "../test/integration.js";
import { createS3Storage } from "./storage.js";

// Real MinIO, because the point is that our S3 calls work against it.
if (config.storage.kind !== "minio") throw new Error("These tests run against MinIO; unset S3_BUCKET");
const minio = config.storage;
const storage = createS3Storage(minio);

beforeAll(async () => {
  try {
    await storage.createBucket();
  } catch (err) {
    throw new Error("Integration tests need a running MinIO. Run: docker compose up -d minio", { cause: err });
  }
});

describe("createS3Storage", () => {
  it("stores, reads back and deletes a file byte for byte", async () => {
    const key = unique("test");
    const content = Buffer.from([0, 255, 10, 13, 128]);

    await storage.put(key, content, "application/octet-stream");
    expect(await buffer(await storage.get(key))).toEqual(content);

    await storage.delete(key);
    await expect(storage.get(key)).rejects.toMatchObject({ name: "NoSuchKey" });
    await storage.delete(key); // already gone: still fine
  });

  it("can create the bucket twice", async () => {
    await storage.createBucket();
  });

  it("does not serve files to anonymous callers", async () => {
    const key = unique("test");
    await storage.put(key, Buffer.from("secret"), "text/plain");
    const { host, port, bucket } = minio;
    const res = await fetch(`http://${host}:${port}/${bucket}/${key}`);
    expect(res.status).toBe(403);
    await storage.delete(key);
  });
});
