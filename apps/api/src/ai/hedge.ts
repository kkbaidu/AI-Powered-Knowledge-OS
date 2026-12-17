import type { EmbeddingProvider } from "./embeddings.js";

// A hedged request (ADR-056): if the first attempt hasn't answered after `afterMs`, a second
// one starts, and whichever answers first wins. Gemini's embedding latency has a long tail
// (most questions in under a second, now and then four), and a person is waiting. A second
// request for the slow few costs far less than an answer that searched by keywords alone.
// An attempt that fails before the hedge is due starts the second one at once. It rejects
// only when every attempt has failed, with the last error.
export function hedged<T>(attempt: () => Promise<T>, afterMs: number, attempts = 2): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let started = 0;
    let failed = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const start = () => {
      clearTimeout(timer);
      if (settled || started >= attempts) return;
      started++;
      if (started < attempts) timer = setTimeout(start, afterMs);
      attempt().then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err: unknown) => {
          failed++;
          if (settled) return;
          if (failed === attempts) {
            settled = true;
            reject(err);
          } else if (started === failed) {
            start(); // nothing else is running: don't wait for the hedge
          }
        },
      );
    };
    start();
  });
}

// Questions are hedged; documents are not: the worker isn't in a hurry, and retries on its own.
export function hedgedQueries(inner: EmbeddingProvider, afterMs: number): EmbeddingProvider {
  return {
    model: inner.model,
    embedDocuments: (items) => inner.embedDocuments(items),
    embedQuery: (question) => hedged(() => inner.embedQuery(question), afterMs),
  };
}
