import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createTaskProtection, protectWhileBusy } from "./taskProtection.js";

const fakeAgent = () => {
  const calls: unknown[] = [];
  const fetchFn = vi.fn(async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => "" };
  });
  return { calls, fetchFn };
};

describe("task protection", () => {
  it("protects the task while any job runs, and lets go when the last one ends", async () => {
    const { calls, fetchFn } = fakeAgent();
    const p = createTaskProtection("http://169.254.170.2/api/task", fetchFn);
    p.started();
    p.started();
    p.finished();
    p.finished();
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls).toEqual([
      { ProtectionEnabled: true, ExpiresInMinutes: 30 },
      { ProtectionEnabled: true, ExpiresInMinutes: 30 },
      { ProtectionEnabled: false },
    ]);
    expect(fetchFn.mock.calls[0]![0]).toBe("http://169.254.170.2/api/task/task-protection/v1/state");
  });

  it("does nothing outside ECS", () => {
    const { fetchFn } = fakeAgent();
    const p = createTaskProtection(undefined, fetchFn);
    p.started();
    p.finished();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("never goes below idle when a job fails that this process never started", async () => {
    const { calls, fetchFn } = fakeAgent();
    const p = createTaskProtection("http://agent", fetchFn);
    p.finished();
    p.started();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ ProtectionEnabled: true, ExpiresInMinutes: 30 });
  });

  it("follows the BullMQ workers' job events", async () => {
    const { calls, fetchFn } = fakeAgent();
    const docs = new EventEmitter();
    const agents = new EventEmitter();
    protectWhileBusy(createTaskProtection("http://agent", fetchFn), [docs, agents]);
    docs.emit("active");
    agents.emit("active");
    docs.emit("completed");
    agents.emit("failed");
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.at(-1)).toEqual({ ProtectionEnabled: false });
  });

  it("keeps the worker running when the ECS agent refuses", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("connection refused"));
    const p = createTaskProtection("http://agent", fetchFn);
    expect(() => p.started()).not.toThrow();
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalled());
  });
});
