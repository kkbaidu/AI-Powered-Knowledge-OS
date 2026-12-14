import type { Readable } from "node:stream";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import type { Config } from "../config.js";

// What the app depends on. S3 (MinIO locally) is production; tests use an in-memory one.
export interface FileStorage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Readable>;
  delete(key: string): Promise<void>; // succeeds if the file is already gone
}

export interface S3Storage extends FileStorage {
  createBucket(): Promise<void>;
}

export function createS3Storage(cfg: Config["storage"]): S3Storage {
  // Bounded, so a hung storage server fails the request instead of holding it forever.
  const requestHandler = { connectionTimeout: 3_000, requestTimeout: 30_000, throwOnRequestTimeout: true };
  const client =
    cfg.kind === "s3"
      ? // AWS: no endpoint and no keys. The SDK finds the ECS task role's credentials itself.
        new S3Client({ region: cfg.region, requestHandler })
      : new S3Client({
          endpoint: `http://${cfg.host}:${cfg.port}`,
          region: "us-east-1", // MinIO ignores it, the SDK requires one
          forcePathStyle: true, // host/bucket/key; MinIO has no per-bucket hostnames
          credentials: { accessKeyId: cfg.rootUser, secretAccessKey: cfg.rootPassword },
          requestHandler,
        });
  const Bucket = cfg.bucket;

  return {
    async put(Key, Body, ContentType) {
      await client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType }));
    },
    async get(Key) {
      const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));
      if (!Body) throw new Error("Storage returned no body");
      return Body as Readable; // always a Node stream when running in Node
    },
    async delete(Key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key }));
    },
    // New buckets are private: files are only reachable through the API.
    async createBucket() {
      try {
        await client.send(new CreateBucketCommand({ Bucket }));
      } catch (err) {
        if (err instanceof S3ServiceException && err.name === "BucketAlreadyOwnedByYou") return;
        throw err;
      }
    },
  };
}
