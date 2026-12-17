import { fork } from "node:child_process";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UnprocessableFileError, type Extraction, type FailureReason } from "./extract.js";

export interface ExtractionRequest {
  mimeType: string;
  content: Uint8Array;
}
export type ExtractionResult = Extraction | { reason: FailureReason; detail: string };

const TIMEOUT_MS = 60_000;
const here = dirname(fileURLToPath(import.meta.url));
const extension = extname(fileURLToPath(import.meta.url)); // .ts in development, .js when built

// Parses the file in its own process. A file built to hang or exhaust memory takes down
// that process and not the worker, and the worker stays free to renew its job locks.
export function runExtraction(
  request: ExtractionRequest,
  { timeoutMs = TIMEOUT_MS, entry = join(here, `extractionProcess${extension}`) } = {},
): Promise<Extraction> {
  return new Promise((resolve, reject) => {
    const child = fork(entry, {
      cwd: here,
      env: {}, // no database password or other secrets for a hostile file to find
      execArgv: ["--max-old-space-size=512", ...(extension === ".ts" ? ["--import", "tsx"] : [])],
      serialization: "advanced", // sends the file as bytes, not as JSON
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(kill, timeoutMs);
    process.once("exit", kill); // do not leave it running if the worker is stopped
    let result: ExtractionResult | undefined;

    child.once("message", (message) => (result = message as ExtractionResult));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      process.off("exit", kill);
      if (!result) reject(new Error(`Extraction process died (code ${code}, signal ${signal})`));
      else if ("blocks" in result) resolve({ blocks: result.blocks, scanned: result.scanned ?? [] });
      else reject(new UnprocessableFileError(result.reason, { cause: result.detail }));
    });
    child.send(request, (err) => err && reject(err));
  });
}
