import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueueHandle } from "./documentQueue.js";
import { ALL_QUEUES, publishQueueMetrics, readBacklog, type MetricDatum } from "./queueMetrics.js";

const queue = (name: string, waiting: number, oldestAt: number | null): QueueHandle => ({
  name,
  counts: async () => ({ waiting, active: 2, delayed: 5, failed: 0 }),
  oldestWaitingAt: async () => oldestAt,
  close: async () => undefined,
});
const value = (data: MetricDatum[], name: MetricDatum["name"], q: string) => data.find((d) => d.name === name && d.queue === q)?.value;

describe("readBacklog", () => {
  const now = 1_000_000_000;

  it("counts waiting jobs only: running and retrying ones are not backlog", async () => {
    const data = await readBacklog([queue("document-processing", 3, now - 90_000)], now);
    expect(value(data, "JobsWaiting", "document-processing")).toBe(3);
    expect(value(data, "OldestJobAgeSeconds", "document-processing")).toBe(90);
  });

  it("adds the queues up, and takes the oldest job across them", async () => {
    const data = await readBacklog([queue("document-processing", 3, now - 90_000), queue("agent-runs", 4, now - 600_000)], now);
    expect(value(data, "JobsWaiting", ALL_QUEUES)).toBe(7);
    expect(value(data, "OldestJobAgeSeconds", ALL_QUEUES)).toBe(600);
  });

  it("reports an empty queue as age 0, not as missing", async () => {
    const data = await readBacklog([queue("document-processing", 0, null)], now);
    expect(value(data, "OldestJobAgeSeconds", ALL_QUEUES)).toBe(0);
    expect(value(data, "JobsWaiting", ALL_QUEUES)).toBe(0);
  });
});

describe("publishQueueMetrics", () => {
  afterEach(() => vi.useRealTimers());

  it("publishes at once and then every interval, and survives a failed publish", async () => {
    vi.useFakeTimers();
    const put = vi.fn().mockRejectedValueOnce(new Error("throttled")).mockResolvedValue(undefined);
    const stop = publishQueueMetrics([queue("document-processing", 1, null)], { put }, 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(put).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(put).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(put).toHaveBeenCalledTimes(2);
  });
});
