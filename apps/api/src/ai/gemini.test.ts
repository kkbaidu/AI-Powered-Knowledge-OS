import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { EMBEDDING_DIMENSIONS } from "./embeddings.js";
import { createGeminiEmbeddings, EmbeddingRequestError } from "./gemini.js";

interface Received {
  url: string;
  apiKey: string | undefined;
  body: { requests: { model: string; content: { parts: { text: string }[] }; outputDimensionality: number }[] };
}

// A stand-in for Google's API. Each response decides what the next request gets.
async function fakeGemini(...responses: ((r: Received) => [number, unknown, Record<string, string>?])[]) {
  const received: Received[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const part of req) raw += part;
    const r = { url: req.url!, apiKey: req.headers["x-goog-api-key"] as string, body: JSON.parse(raw) };
    received.push(r);
    const [status, body, headers = {}] = (responses.shift() ?? ok)(r);
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { received, provider: createGeminiEmbeddings({ apiKey: "test-key", baseUrl, retryDelaysMs: [1, 1] }) };
}
const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

// Answers every text with the vector [3, 4, 0, 0, ...], whose length is 5.
const ok = (r: Received): [number, unknown] => [
  200,
  { embeddings: r.body.requests.map(() => ({ values: [3, 4, ...Array(EMBEDDING_DIMENSIONS - 2).fill(0)] })) },
];

describe("Gemini embeddings", () => {
  it("sends documents in Google's format, with the key in a header, and normalizes the vectors", async () => {
    const { received, provider } = await fakeGemini();

    const [vector] = await provider.embedDocuments([{ title: "a.pdf > Refunds", text: "Five days." }]);

    expect(received[0]!.url).toBe("/models/gemini-embedding-2:batchEmbedContents");
    expect(received[0]!.apiKey).toBe("test-key");
    expect(received[0]!.body.requests).toEqual([
      {
        model: "models/gemini-embedding-2",
        content: { parts: [{ text: "title: a.pdf > Refunds | text: Five days." }] },
        outputDimensionality: EMBEDDING_DIMENSIONS,
      },
    ]);
    expect(vector!.slice(0, 3)).toEqual([0.6, 0.8, 0]);
  });

  it("phrases a question differently from a document", async () => {
    const { received, provider } = await fakeGemini();
    await provider.embedDocuments([{ title: null, text: "x" }]);
    await provider.embedQuery("how long do refunds take?");
    expect(received.map((r) => r.body.requests[0]!.content.parts[0]!.text)).toEqual([
      "title: none | text: x",
      "task: search result | query: how long do refunds take?",
    ]);
  });

  it("sends at most 100 texts per request and keeps the order", async () => {
    const { received, provider } = await fakeGemini();
    const vectors = await provider.embedDocuments(Array.from({ length: 250 }, (_, i) => ({ title: null, text: `${i}` })));
    expect(received.map((r) => r.body.requests.length)).toEqual([100, 100, 50]);
    expect(received[2]!.body.requests[49]!.content.parts[0]!.text).toBe("title: none | text: 249");
    expect(vectors).toHaveLength(250);
  });

  it("waits and tries again when rate limited or overloaded", async () => {
    const { received, provider } = await fakeGemini(
      () => [429, { error: { message: "quota" } }, { "retry-after": "0" }],
      () => [503, { error: { message: "overloaded" } }],
    );
    expect(await provider.embedQuery("q")).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(received).toHaveLength(3);
  });

  it("gives up after its retries, and does not retry a bad request", async () => {
    const limited = await fakeGemini(...Array(3).fill(() => [429, {}]));
    await expect(limited.provider.embedQuery("q")).rejects.toMatchObject({ status: 429 });
    expect(limited.received).toHaveLength(3);

    const bad = await fakeGemini(() => [400, { error: { message: "API key not valid" } }]);
    await expect(bad.provider.embedQuery("q")).rejects.toThrow(EmbeddingRequestError);
    expect(bad.received).toHaveLength(1);
  });

  it("refuses an answer with the wrong number or size of vectors", async () => {
    const short = await fakeGemini(() => [200, { embeddings: [{ values: [1, 2] }] }]);
    await expect(short.provider.embedQuery("q")).rejects.toThrow();
    const missing = await fakeGemini(() => [200, { embeddings: [] }]);
    await expect(missing.provider.embedQuery("q")).rejects.toThrow("wrong number");
  });
});
