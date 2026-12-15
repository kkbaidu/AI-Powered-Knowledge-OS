import { logger } from "../logger.js";

// ECS task scale-in protection (ADR-031). When the backlog shrinks, the scaler removes a
// worker task, and ECS picks which one. An agent run is never retried (it may already have
// called tools), so a task that is in the middle of one must not be the one picked. While
// this process has a job running, it asks the ECS agent to protect its own task; once idle,
// it lets go. Deployments wait for protection too, so it expires on its own: a hung job
// cannot block a deploy forever.

const EXPIRES_IN_MINUTES = 30;

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface TaskProtection {
  /** A job started in this process. */
  started(): void;
  /** A job ended, whether it succeeded or failed. */
  finished(): void;
}

/**
 * `agentUri` is ECS_AGENT_URI, which ECS sets in every task (Fargate platform 1.4+).
 * Without it (local, tests) nothing is protected and nothing is called.
 */
export function createTaskProtection(agentUri: string | undefined, fetchFn: Fetch = fetch): TaskProtection {
  let busy = 0;
  let protectedNow = false;

  const set = async (enabled: boolean) => {
    if (!agentUri) return;
    try {
      const res = await fetchFn(`${agentUri}/task-protection/v1/state`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(enabled ? { ProtectionEnabled: true, ExpiresInMinutes: EXPIRES_IN_MINUTES } : { ProtectionEnabled: false }),
      });
      if (!res.ok) logger.warn({ status: res.status, body: await res.text() }, "Task protection request refused");
    } catch (err) {
      // Not fatal: without protection a scale-in may interrupt a job, which is what
      // happens anyway on a Spot interruption.
      logger.warn({ err }, "Task protection request failed");
    }
  };

  return {
    started() {
      busy += 1;
      // Renewed on every job start, so a busy task stays protected beyond one expiry.
      protectedNow = true;
      void set(true);
    },
    finished() {
      busy = Math.max(0, busy - 1);
      if (busy === 0 && protectedNow) {
        protectedNow = false;
        void set(false);
      }
    },
  };
}

interface WorkerEvents {
  on(event: "active", listener: () => void): unknown;
  on(event: "completed" | "failed", listener: () => void): unknown;
}

/** Protects the task while any of these BullMQ workers has a job running. */
export function protectWhileBusy(protection: TaskProtection, workers: WorkerEvents[]): void {
  for (const w of workers) {
    w.on("active", () => protection.started());
    w.on("completed", () => protection.finished());
    w.on("failed", () => protection.finished());
  }
}
