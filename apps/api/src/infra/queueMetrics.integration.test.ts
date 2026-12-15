import { afterAll, describe, expect, it } from "vitest";
import { Queue } from "bullmq";
import { config } from "../config.js";
import { unique } from "../test/integration.js";
import { createAgentQueue } from "./agentQueue.js";
import { createDocumentQueue } from "./documentQueue.js";
import { readBacklog } from "./queueMetrics.js";
import { redisConnection } from "./redis.js";

// Against real Redis: the age of the backlog depends on BullMQ returning the oldest
// waiting job first, which an in-memory fake would only assume.
const docName = unique("metrics-docs");
const agentName = unique("metrics-agents");
const docs = createDocumentQueue(config.redis, docName);
const agents = createAgentQueue(config.redis, agentName);

afterAll(async () => {
  for (const name of [docName, agentName]) {
    const q = new Queue(name, { connection: redisConnection(config.redis) });
    await q.obliterate({ force: true });
    await q.close();
  }
  await Promise.all([docs.close(), agents.close()]);
});

describe("queue backlog (Redis)", () => {
  it("reports no oldest job for an empty queue", async () => {
    expect(await docs.oldestWaitingAt()).toBeNull();
  });

  it("finds the job that has waited longest, and counts both queues", async () => {
    const before = Date.now();
    await docs.add("first");
    await new Promise((r) => setTimeout(r, 20));
    await docs.add("second");
    await agents.add("run-1");

    const oldest = await docs.oldestWaitingAt();
    expect(oldest).not.toBeNull();
    expect(oldest!).toBeGreaterThanOrEqual(before);
    expect(oldest!).toBeLessThan(before + 20); // the first job, not the second

    const data = await readBacklog([docs, agents], oldest! + 30_000);
    expect(data).toContainEqual({ name: "JobsWaiting", queue: docName, value: 2 });
    expect(data).toContainEqual({ name: "JobsWaiting", queue: "all", value: 3 });
    expect(data).toContainEqual({ name: "OldestJobAgeSeconds", queue: "all", value: 30 });
  });
});
