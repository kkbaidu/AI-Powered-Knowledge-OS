import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGeminiPageReader } from "./geminiPages.js";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

// A stand-in for Gemini: answers each request with the next reply, as [status, body].
async function fakeGemini(...replies: [number, unknown][]) {
  const received: { url: string; apiKey: string; body: { contents: { parts: Record<string, unknown>[] }[]; generationConfig: Record<string, unknown> } }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    received.push({ url: req.url!, apiKey: req.headers["x-goog-api-key"] as string, body: JSON.parse(raw) });
    const [status, body] = replies[Math.min(received.length - 1, replies.length - 1)]!;
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { received, reader: createGeminiPageReader({ apiKey: "test-key", baseUrl, retryDelaysMs: [1] }) };
}

const answer = (pages: unknown, finishReason = "STOP") => [
  200,
  { candidates: [{ content: { parts: [{ text: JSON.stringify({ pages }) }] }, finishReason }] },
] as [number, unknown];
const pdf = new Uint8Array([37, 80, 68, 70]); // "%PDF"

describe("the Gemini page reader", () => {
  it("sends the pages as a PDF, asks for a transcript, and returns each page's text in order", async () => {
    const { received, reader } = await fakeGemini(answer([{ page: 2, text: "Second" }, { page: 1, text: "First" }]));
    expect(await reader.read(pdf, 2)).toEqual(["First", "Second"]);

    const [request] = received;
    expect(request!.url).toMatch(/:generateContent$/);
    expect(request!.apiKey).toBe("test-key");
    const [file, prompt] = request!.body.contents[0]!.parts;
    expect(file).toEqual({ inlineData: { mimeType: "application/pdf", data: "JVBERg==" } });
    expect(String(prompt!.text)).toMatch(/2 scanned pages.*exactly as it is written/s);
    expect(request!.body.generationConfig).toMatchObject({ temperature: 0, responseMimeType: "application/json" });
  });

  it("keeps every page on its own number when the model skips one", async () => {
    const { reader } = await fakeGemini(answer([{ page: 1, text: "First" }, { page: 3, text: "Third" }]));
    expect(await reader.read(pdf, 3)).toEqual(["First", "", "Third"]);
  });

  it("retries a rate limit, then gives up with a reason", async () => {
    const { received, reader } = await fakeGemini([429, {}], answer([{ page: 1, text: "Read" }]));
    expect(await reader.read(pdf, 1)).toEqual(["Read"]);
    expect(received).toHaveLength(2);

    const failing = await fakeGemini([503, {}]);
    await expect(failing.reader.read(pdf, 1)).rejects.toMatchObject({ reason: "unavailable" });
    expect(failing.received).toHaveLength(2); // the first try, and one retry
  });

  it("refuses a transcript that was cut short, blocked, or isn't JSON", async () => {
    await expect((await fakeGemini(answer([], "MAX_TOKENS"))).reader.read(pdf, 1)).rejects.toMatchObject({ reason: "incomplete" });
    await expect((await fakeGemini(answer([], "RECITATION"))).reader.read(pdf, 1)).rejects.toMatchObject({ reason: "blocked" });
    await expect((await fakeGemini([200, { promptFeedback: { blockReason: "OTHER" } }])).reader.read(pdf, 1)).rejects.toMatchObject({
      reason: "blocked",
    });
    const notJson = await fakeGemini([200, { candidates: [{ content: { parts: [{ text: "Page 1: hello" }] }, finishReason: "STOP" }] }]);
    await expect(notJson.reader.read(pdf, 1)).rejects.toMatchObject({ reason: "bad_response" });
  });
});
