import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import type { AgentRequest } from "./agentModel.js";
import { createGeminiAgent } from "./geminiAgent.js";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

// A stand-in for Gemini's generateContent.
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
  return { received, agent: createGeminiAgent({ apiKey: "test-key", baseUrl, retryDelayMs: 1 }) };
}

const json = (body: unknown, status = 200) => (res: ServerResponse) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const candidate = (parts: unknown[], finishReason = "STOP") => ({
  candidates: [{ content: { role: "model", parts }, finishReason }],
  usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 7, thoughtsTokenCount: 3 },
});

const tools = [{ name: "search_documents", description: "Search.", parameters: { type: "object" as const, properties: { query: { type: "string" } } } }];
const signal = () => new AbortController().signal;

describe("Gemini agent model", () => {
  it("declares the tools, and reads a function call with its id and thought signature", async () => {
    const { received, agent } = await fakeGemini(
      json(candidate([{ functionCall: { id: "c1", name: "search_documents", args: { query: "refunds" } }, thoughtSignature: "SIG" }])),
    );

    const res = await agent.generate({ system: "Rules.", turns: [{ role: "user", text: "Find refunds" }], tools, allowTools: true }, signal());

    expect(received[0]!.url).toBe("/models/gemini-3.5-flash-lite:generateContent");
    expect(received[0]!.apiKey).toBe("test-key");
    expect(received[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: "Rules." }] },
      contents: [{ role: "user", parts: [{ text: "Find refunds" }] }],
      tools: [{ functionDeclarations: tools }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    });
    expect(res).toEqual({
      parts: [{ type: "call", id: "c1", name: "search_documents", args: { query: "refunds" }, signature: "SIG" }],
      usage: { inputTokens: 50, outputTokens: 10 },
    });
  });

  it("sends the model's turn back unchanged, signatures included, and the results as one user turn", async () => {
    const { received, agent } = await fakeGemini(json(candidate([{ text: "Done [1]." }])));
    const request: AgentRequest = {
      system: "Rules.",
      tools,
      allowTools: false,
      turns: [
        { role: "user", text: "Find refunds" },
        {
          role: "model",
          parts: [
            { type: "text", text: "Searching.", signature: "T" },
            { type: "call", id: "c1", name: "search_documents", args: { query: "a" }, signature: "SIG" },
            { type: "call", id: "c2", name: "search_documents", args: { query: "b" } },
          ],
        },
        {
          role: "tool",
          results: [
            { id: "c1", name: "search_documents", output: { results: [] } },
            { id: "c2", name: "search_documents", output: { error: "x" } },
          ],
        },
      ],
    };

    const res = await agent.generate(request, signal());

    // Without the signature Gemini 3 answers 400; a reordered or split result turn too.
    expect(received[0]!.body.contents).toEqual([
      { role: "user", parts: [{ text: "Find refunds" }] },
      {
        role: "model",
        parts: [
          { text: "Searching.", thoughtSignature: "T" },
          { functionCall: { id: "c1", name: "search_documents", args: { query: "a" } }, thoughtSignature: "SIG" },
          { functionCall: { id: "c2", name: "search_documents", args: { query: "b" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { id: "c1", name: "search_documents", response: { results: [] } } },
          { functionResponse: { id: "c2", name: "search_documents", response: { error: "x" } } },
        ],
      },
    ]);
    expect(received[0]!.body.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
    expect(res.parts).toEqual([{ type: "text", text: "Done [1]." }]);
  });

  it("leaves out the model's private thoughts", async () => {
    const { agent } = await fakeGemini(json(candidate([{ text: "hmm", thought: true }, { text: "Answer." }])));
    const res = await agent.generate({ system: "", turns: [{ role: "user", text: "q" }], tools, allowTools: true }, signal());
    expect(res.parts).toEqual([{ type: "text", text: "Answer." }]);
  });

  it("tries once more when Gemini is overloaded", async () => {
    let calls = 0;
    const { received, agent } = await fakeGemini((res) => (++calls === 1 ? res.writeHead(503).end("busy") : json(candidate([{ text: "ok" }]))(res)));
    const res = await agent.generate({ system: "", turns: [{ role: "user", text: "q" }], tools, allowTools: true }, signal());
    expect(res.parts).toEqual([{ type: "text", text: "ok" }]);
    expect(received).toHaveLength(2);
  });

  it("reports rate limits, blocks, malformed calls and cut-off answers", async () => {
    const ask = (agent: ReturnType<typeof createGeminiAgent>) =>
      agent.generate({ system: "", turns: [{ role: "user", text: "q" }], tools, allowTools: true }, signal());

    await expect(ask((await fakeGemini(json({ error: "quota" }, 429))).agent)).rejects.toMatchObject({ reason: "rate_limited" });
    await expect(ask((await fakeGemini(json({ promptFeedback: { blockReason: "SAFETY" } }))).agent)).rejects.toMatchObject({ reason: "blocked" });
    await expect(ask((await fakeGemini(json(candidate([], "MALFORMED_FUNCTION_CALL")))).agent)).rejects.toMatchObject({ reason: "bad_response" });
    await expect(ask((await fakeGemini(json(candidate([{ text: "half" }], "MAX_TOKENS")))).agent)).rejects.toMatchObject({ reason: "incomplete" });
    await expect(ask((await fakeGemini(json({ candidates: "nonsense" }))).agent)).rejects.toMatchObject({ reason: "bad_response" });
  });
});
