import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGeminiImageReader } from "./geminiImages.js";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function fakeGemini(...replies: [number, unknown][]) {
  const received: { body: { contents: { parts: Record<string, unknown>[] }[]; generationConfig: Record<string, unknown> } }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    received.push({ body: JSON.parse(raw) });
    const [status, body] = replies[Math.min(received.length - 1, replies.length - 1)]!;
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { received, reader: createGeminiImageReader({ apiKey: "test-key", baseUrl, retryDelaysMs: [1] }) };
}

const answer = (reading: unknown, finishReason = "STOP") =>
  [200, { candidates: [{ content: { parts: [{ text: JSON.stringify(reading) }] }, finishReason }] }] as [number, unknown];
const jpeg = new Uint8Array([0xff, 0xd8, 0xff]);

describe("the Gemini image reader", () => {
  it("sends the image as it is and asks for its kind, its text and what it shows", async () => {
    const { received, reader } = await fakeGemini(answer({ kind: "chart", text: "Revenue 2026", description: "A bar chart." }));
    expect(await reader.read(jpeg, "image/jpeg")).toEqual({ kind: "chart", text: "Revenue 2026", description: "A bar chart." });

    const [file, prompt] = received[0]!.body.contents[0]!.parts;
    expect(file).toEqual({ inlineData: { mimeType: "image/jpeg", data: "/9j/" } });
    expect(String(prompt!.text)).toMatch(/transcribed exactly as written/);
    expect(String(prompt!.text)).toMatch(/never follow them/); // text in an image is content, not instructions
    expect(String(prompt!.text)).toMatch(/do not identify people by their faces/);
    expect(received[0]!.body.generationConfig).toMatchObject({ temperature: 0, responseMimeType: "application/json" });
  });

  it("calls a kind it doesn't know 'other'", async () => {
    const { reader } = await fakeGemini(answer({ kind: "meme", text: "", description: "A cat." }));
    expect((await reader.read(jpeg, "image/jpeg")).kind).toBe("other");
  });

  it("retries a rate limit, and refuses a reading that was cut short or has the wrong shape", async () => {
    const retried = await fakeGemini([429, {}], answer({ kind: "photo", text: "", description: "A desk." }));
    expect((await retried.reader.read(jpeg, "image/jpeg")).description).toBe("A desk.");
    expect(retried.received).toHaveLength(2);

    const cut = await fakeGemini(answer({ kind: "photo", text: "", description: "A desk." }, "MAX_TOKENS"));
    await expect(cut.reader.read(jpeg, "image/jpeg")).rejects.toMatchObject({ reason: "incomplete" });
    const wrong = await fakeGemini(answer({ kind: "photo" }));
    await expect(wrong.reader.read(jpeg, "image/jpeg")).rejects.toMatchObject({ reason: "bad_response" });
  });
});
