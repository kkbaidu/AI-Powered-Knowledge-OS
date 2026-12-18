import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { API_URL, GEMINI_CHAT_MODEL } from "./geminiChat.js";

// One request to Gemini that reads a file or text and answers in JSON of a given shape: shared
// by the scanned-page reader (ADR-048), the image reader (ADR-055) and the date reader (ADR-057). Retries rate limits and
// server errors twice, refuses anything cut short, blocked or not JSON.

// Not shown to users, and it contains none of their text.
export class GeminiReadError extends Error {
  constructor(readonly reason: "unavailable" | "blocked" | "incomplete" | "bad_response", detail: string) {
    super(`Gemini reading failed (${reason}): ${detail.slice(0, 200)}`);
    this.name = "GeminiReadError";
  }
}

export interface ReadOptions {
  apiKey: string;
  baseUrl?: string; // tests point it at a local server
  timeoutMs?: number;
  retryDelaysMs?: number[];
}

export interface ReadRequest {
  file?: { mimeType: string; data: Uint8Array }; // none: the prompt carries the text
  prompt: string;
  responseSchema: object;
  maxOutputTokens: number;
}

const responseBody = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })) }).optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
});

export const READ_MODEL = GEMINI_CHAT_MODEL;

export function createGeminiRead({ apiKey, baseUrl = API_URL, timeoutMs = 120_000, retryDelaysMs = [2_000, 8_000] }: ReadOptions) {
  const url = `${baseUrl}/models/${READ_MODEL}:generateContent`;
  return async function read(request: ReadRequest): Promise<unknown> {
    const body = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            ...(request.file
              ? [{ inlineData: { mimeType: request.file.mimeType, data: Buffer.from(request.file.data).toString("base64") } }]
              : []),
            { text: request.prompt },
          ],
        },
      ],
      generationConfig: {
        temperature: 0, // a reading, not a composition
        responseMimeType: "application/json",
        responseSchema: request.responseSchema,
        maxOutputTokens: request.maxOutputTokens,
        thinkingConfig: { thinkingLevel: "MINIMAL" },
      },
    });

    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const delay = retryDelaysMs[attempt];
        if ((res.status === 429 || res.status >= 500) && delay !== undefined) {
          await sleep(delay);
          continue;
        }
        throw new GeminiReadError("unavailable", `HTTP ${res.status}: ${await res.text()}`);
      }

      const parsed = responseBody.safeParse(await res.json());
      if (!parsed.success) throw new GeminiReadError("bad_response", parsed.error.message);
      const { candidates, promptFeedback } = parsed.data;
      if (promptFeedback?.blockReason) throw new GeminiReadError("blocked", promptFeedback.blockReason);
      const candidate = candidates?.[0];
      if (candidate?.finishReason !== "STOP") {
        throw new GeminiReadError(candidate?.finishReason === "MAX_TOKENS" ? "incomplete" : "blocked", candidate?.finishReason ?? "no candidate");
      }
      const json = (candidate.content?.parts ?? [])
        .filter((p) => !p.thought)
        .map((p) => p.text ?? "")
        .join("");
      try {
        return JSON.parse(json) as unknown;
      } catch (err) {
        throw new GeminiReadError("bad_response", String(err));
      }
    }
  };
}
