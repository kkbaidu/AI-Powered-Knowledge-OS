import { defineConfig } from "vitest/config";

// The logic worth testing (stream parsing, citations, token refresh) is plain functions,
// so tests run in Node without a browser emulator.
export default defineConfig({ test: { environment: "node" } });
