import { Readable } from "node:stream";
import type { FileStorage } from "../infra/storage.js";

// In-memory FileStorage. `files` is exposed so tests can check what is stored.
export function createMemoryStorage() {
  const files = new Map<string, Buffer>();
  return {
    files,
    async put(key: string, body: Buffer): Promise<void> {
      files.set(key, body);
    },
    async get(key: string): Promise<Readable> {
      const file = files.get(key);
      if (!file) throw new Error("NoSuchKey");
      return Readable.from([file]);
    },
    async delete(key: string): Promise<void> {
      files.delete(key);
    },
  } satisfies FileStorage & { files: Map<string, Buffer> };
}
