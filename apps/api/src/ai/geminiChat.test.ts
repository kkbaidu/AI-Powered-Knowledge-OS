import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "./chat.js";
import { createGeminiChat } from "./geminiChat.js";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

// A stand-in for Gemini that replies with the given server-sent events.
async function fakeGemini(reply: (res: ServerResponse) => void) {
  const received: { url: string; apiKey: string; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    received.push({ url: req.url!, apiKey: req.headers["x-goog-api-key"] as string, body: JSON.parse(raw) });
    reply(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { received, chat: createGeminiChat({ apiKey: "test-key", baseUrl, retryDelayMs: 1 }) };
}

const sse = (...events: unknown[]) => (res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  // Split oddly across writes, as a network would.
  const text = events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join("");
  res.write(text.slice(0, 7));
  res.end(text.slice(7));
};
const part = (text: string, thought = false) => ({ candidates: [{ content: { parts: [{ text, thought }] } }] });
const last = (text: string) => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });

async function collect(stream: AsyncIterable<ChatEvent>) {
  const events: ChatEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
}
const request = { system: "Be brief.", messages: [{ role: "user" as const, text: "Hi" }] };

// Passes the bytes on in two reads, cut at the given place.
const cutAt = (at: number) =>
  new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, out) {
      out.enqueue(bytes.subarray(0, at));
      out.enqueue(bytes.subarray(at));
    },
  });

describe("Gemini chat", () => {
  it("says the AI is busy when Gemini gives up part way for load", async () => {
    const { chat } = await fakeGemini(sse(part("Refunds ta"), { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } }));
    await expect(collect(chat.stream(request, new AbortController().signal))).rejects.toMatchObject({ reason: "rate_limited" });
  });

  it("reads the stream whole wherever the network happens to cut it", async () => {
    // Between the \r and the \n of a line ending, too: that once lost the last event, and
    // a finished answer was reported as one the AI could not finish.
    const bytes = Buffer.from([part("Hé"), last("llo")].map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(""));
    const chat = createGeminiChat({ apiKey: "test-key" });
    const broken: number[] = [];
    for (let at = 1; at < bytes.length; at++) {
      vi.stubGlobal("fetch", async () => new Response(new Blob([bytes]).stream().pipeThrough(cutAt(at))));
      const text = await collect(chat.stream(request, new AbortController().signal)).then((all) => all.map((e) => (e.type === "text" ? e.text : "")).join(""), String);
      if (text !== "Héllo") broken.push(at);
    }
    vi.unstubAllGlobals();
    expect(broken).toEqual([]);
  });

  it("sends the request in Google's format with the key in a header, and streams the text", async () => {
    const { received, chat } = await fakeGemini(
      sse(part("thinking...", true), part("Hel"), part("lo"), {
        ...last("!"),
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 2 },
      }),
    );

    const events = await collect(chat.stream(request, new AbortController().signal));

    expect(received[0]!.url).toBe("/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse");
    expect(received[0]!.apiKey).toBe("test-key");
    expect(received[0]!.body).toEqual({
      systemInstruction: { parts: [{ text: "Be brief." }] },
      contents: [{ role: "user", parts: [{ text: "Hi" }] }],
      generationConfig: { maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: "MINIMAL" } },
    });
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "text", text: "!" },
      { type: "usage", inputTokens: 12, outputTokens: 5 },
    ]);
  });

  it("thinks a little, with room for it, when asked to be thorough", async () => {
    const { chat, received } = await fakeGemini(sse(last("Hi")));
    await collect(chat.stream({ ...request, thorough: true }, new AbortController().signal));
    expect(received[0]!.body).toMatchObject({ generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: "LOW" } } });
  });

  it("tries once more when Gemini is overloaded, before anything was streamed", async () => {
    let calls = 0;
    const { received, chat } = await fakeGemini((res) =>
      ++calls === 1 ? res.writeHead(503).end("high demand") : sse(last("ok"))(res),
    );
    expect(await collect(chat.stream(request, new AbortController().signal))).toEqual([{ type: "text", text: "ok" }]);
    expect(received).toHaveLength(2);
  });

  it("reports a blocked question, a rate limit and a server error", async () => {
    const blocked = await fakeGemini(sse({ promptFeedback: { blockReason: "SAFETY" } }));
    await expect(collect(blocked.chat.stream(request, new AbortController().signal))).rejects.toMatchObject({ reason: "blocked" });

    const limited = await fakeGemini((res) => res.writeHead(429).end("quota"));
    await expect(collect(limited.chat.stream(request, new AbortController().signal))).rejects.toMatchObject({ reason: "rate_limited" });
    expect(limited.received).toHaveLength(2);

    const down = await fakeGemini((res) => res.writeHead(500).end());
    await expect(collect(down.chat.stream(request, new AbortController().signal))).rejects.toMatchObject({ reason: "unavailable" });
    expect(down.received).toHaveLength(1);
  });

  it("never passes off half an answer as finished", async () => {
    const cases = [
      [sse(part("Half an ans")), "incomplete"], // the connection closed early
      [sse(part("Long"), { candidates: [{ finishReason: "MAX_TOKENS" }] }), "incomplete"],
      [sse(part("Quoting"), { candidates: [{ finishReason: "RECITATION" }] }), "blocked"],
      [sse({ candidates: [{ finishReason: "SAFETY" }] }), "blocked"],
    ] as const;
    for (const [reply, reason] of cases) {
      const { chat } = await fakeGemini(reply);
      await expect(collect(chat.stream(request, new AbortController().signal))).rejects.toMatchObject({ reason });
    }
  });

  it("stops when aborted", async () => {
    const { chat } = await fakeGemini((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(part("first"))}\n\n`); // then nothing more
    });
    const stop = new AbortController();
    const seen: ChatEvent[] = [];
    await expect(
      (async () => {
        for await (const e of chat.stream(request, stop.signal)) {
          seen.push(e);
          stop.abort();
        }
      })(),
    ).rejects.toThrow();
    expect(seen).toEqual([{ type: "text", text: "first" }]);
  });
});
