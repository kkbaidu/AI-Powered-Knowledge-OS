import { extractDocument, UnprocessableFileError } from "./extract.js";
import type { ExtractionRequest, ExtractionResult } from "./runExtraction.js";

// Entry point of the child process started by runExtraction.ts. Handles one file and exits.
process.once("message", async ({ mimeType, content }: ExtractionRequest) => {
  let result: ExtractionResult;
  try {
    result = await extractDocument(mimeType, content);
  } catch (err) {
    if (!(err instanceof UnprocessableFileError)) throw err;
    result = { reason: err.reason, detail: String(err.cause ?? "") };
  }
  process.send!(result, () => process.exit(0));
});
