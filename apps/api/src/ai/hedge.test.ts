import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { hedged, hedgedQueries } from "./hedge.js";

// Each attempt answers (or fails) after its own delay; `started` records when each began.
function attempts(...plan: { ms: number; fail?: boolean; value?: string }[]) {
  const t0 = Date.now();
  const started: number[] = [];
  const attempt = async () => {
    const step = plan[started.length]!;
    started.push(Date.now() - t0);
    await sleep(step.ms);
    if (step.fail) throw new Error(`attempt ${started.length} failed`);
    return step.value ?? "ok";
  };
  return { attempt, started };
}

describe("hedged", () => {
  it("sends one request when the first answers in time", async () => {
    const { attempt, started } = attempts({ ms: 5, value: "first" });
    expect(await hedged(attempt, 50)).toBe("first");
    await sleep(80);
    expect(started).toHaveLength(1);
  });

  it("starts a second request when the first is slow, and takes whichever answers first", async () => {
    const { attempt, started } = attempts({ ms: 300, value: "slow" }, { ms: 5, value: "hedge" });
    const t0 = Date.now();
    expect(await hedged(attempt, 30)).toBe("hedge");
    expect(Date.now() - t0).toBeLessThan(200);
    expect(started).toHaveLength(2);
    expect(started[1]).toBeGreaterThanOrEqual(25);
  });

  it("still takes the first if it answers after the hedge started", async () => {
    const { attempt } = attempts({ ms: 40, value: "first" }, { ms: 300, value: "hedge" });
    expect(await hedged(attempt, 20)).toBe("first");
  });

  it("retries at once after an early failure, and fails only when every attempt has", async () => {
    const early = attempts({ ms: 1, fail: true }, { ms: 5, value: "second" });
    const t0 = Date.now();
    expect(await hedged(early.attempt, 1_000)).toBe("second");
    expect(Date.now() - t0).toBeLessThan(200); // didn't wait the full second for the hedge

    const both = attempts({ ms: 1, fail: true }, { ms: 1, fail: true });
    await expect(hedged(both.attempt, 1_000)).rejects.toThrow("attempt 2 failed");
  });

  it("is used for questions only, never for documents", async () => {
    let queries = 0;
    let documents = 0;
    const slow = {
      model: "fake",
      embedQuery: async () => (queries++, await sleep(100), [1]),
      embedDocuments: async () => (documents++, await sleep(100), [[1]]),
    };
    const provider = hedgedQueries(slow, 10);
    await provider.embedQuery("q");
    await provider.embedDocuments([{ title: "", text: "d" }]);
    expect({ queries, documents, model: provider.model }).toEqual({ queries: 2, documents: 1, model: "fake" });
  });
});
