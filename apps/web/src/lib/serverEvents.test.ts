import { describe, expect, it } from "vitest";
import { readServerEvents, type ServerEvent } from "./serverEvents";

// A body that arrives in the given pieces, as a network would deliver it.
// With `open`, it never ends, like an answer still being written.
function body(...pieces: string[]) {
  return stream(pieces, false);
}
function stream(pieces: string[], open: boolean) {
  let cancelled = false;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
      if (!open) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream: readable, cancelled: () => cancelled };
}

async function all(stream: ReadableStream<Uint8Array>) {
  const events: ServerEvent[] = [];
  for await (const event of readServerEvents(stream)) events.push(event);
  return events;
}

describe("readServerEvents", () => {
  it("reads events however the bytes are split", async () => {
    const text = 'event: sources\ndata: [1]\n\nevent: token\ndata: {"text":"Hi"}\n\n';
    const whole = await all(body(text).stream);
    expect(whole).toEqual([
      { event: "sources", data: [1] },
      { event: "token", data: { text: "Hi" } },
    ]);
    const split = await all(body(...text.split("")).stream); // one character at a time
    expect(split).toEqual(whole);
  });

  it("handles CRLF line ends split across reads, comments, multi-line data and the default event name", async () => {
    const events = await all(body(": keep-alive\r", "\n\r\ndata: [1,\r", "\ndata: 2]\r\n\r\n").stream);
    expect(events).toEqual([{ event: "message", data: [1, 2] }]); // the data lines join with "\n"
  });

  it("keeps a character whose bytes arrive in two reads", async () => {
    const bytes = new TextEncoder().encode('data: "café ✓"\n\n');
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 11)); // ends inside "é"
        controller.enqueue(bytes.slice(11));
        controller.close();
      },
    });
    expect(await all(readable)).toEqual([{ event: "message", data: "café ✓" }]);
  });

  it("drops an event the stream ended in the middle of", async () => {
    expect(await all(body('data: {"a":1}\n\ndata: {"b"').stream)).toEqual([{ event: "message", data: { a: 1 } }]);
  });

  it("closes the stream when the reader stops early", async () => {
    const { stream: open, cancelled } = stream(["data: 1\n\n", "data: 2\n\n"], true);
    for await (const event of readServerEvents(open)) {
      expect(event.data).toBe(1);
      break;
    }
    expect(cancelled()).toBe(true);
  });
});
