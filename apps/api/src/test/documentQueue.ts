import type { DocumentQueue } from "../infra/documentQueue.js";

// Accepts everything and processes nothing, for tests that are not about the worker.
export const noopDocumentQueue: DocumentQueue = { add: async () => undefined };
