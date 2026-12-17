import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { runExtraction } from "./runExtraction.js";

const request = { mimeType: "text/plain", content: Buffer.from("héllo") };

// Stands in for a parser that a hostile file has taken over.
function script(code: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "atlas-")), "child.mjs");
  writeFileSync(file, code);
  return file;
}

describe("runExtraction", { timeout: 20_000 }, () => {
  it("returns the text, or the reason there is none", async () => {
    expect(await runExtraction(request)).toEqual({ blocks: [{ text: "héllo" }], scanned: [] });
    await expect(runExtraction({ ...request, content: Buffer.from(" ") })).rejects.toMatchObject({ reason: "no_text" });
  });

  it("kills a parser that hangs", async () => {
    const entry = script("process.on('message', () => { for (;;); })");
    await expect(runExtraction(request, { entry, timeoutMs: 1_500 })).rejects.toThrow("SIGKILL");
  });

  it("survives a parser that crashes", async () => {
    const entry = script("process.on('message', () => process.abort())");
    await expect(runExtraction(request, { entry })).rejects.toThrow("Extraction process died");
  });

  it("gives the parser no secrets", async () => {
    vi.stubEnv("ATLAS_TEST_SECRET", "x");
    const entry = script(
      "process.on('message', () => process.send({ blocks: [{ text: String(process.env.ATLAS_TEST_SECRET) }] }, () => process.exit()))",
    );
    expect((await runExtraction(request, { entry })).blocks).toEqual([{ text: "undefined" }]);
    vi.unstubAllEnvs();
  });
});
