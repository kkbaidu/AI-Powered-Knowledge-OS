import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { AgentModel } from "../ai/agentModel.js";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { createDb } from "../db/client.js";
import { agentRuns, agentRunSteps } from "../db/schema/index.js";
import { seedPermissions } from "../db/seed-permissions.js";
import { createPostgresPool } from "../infra/postgres.js";
import { testAuthConfig } from "../test/auth.js";
import { callTool, createFakeAgent, say } from "../test/agentModel.js";
import { noopDocumentQueue } from "../test/documentQueue.js";
import { createTopicEmbeddings } from "../test/embeddings.js";
import { assertDatabaseReady } from "../test/integration.js";
import { noopRateLimiter } from "../test/rateLimiter.js";
import { createMemoryStorage } from "../test/storage.js";
import { tenantFixtures } from "../test/tenants.js";
import { createWorkspace } from "../workspaces/workspaces.service.js";
import { sweepAgentRuns } from "./runSweep.js";

const pool = createPostgresPool(config.postgres);
const db = createDb(pool);
const redis = { ping: async () => "PONG", on: () => undefined } as unknown as Redis;
const { orgOwnedByNewUser, cleanup } = tenantFixtures(db);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const HOUR = 60 * 60_000;

const appWith = (agentModel: AgentModel) =>
  createApp({
    auth: testAuthConfig,
    pgPool: pool,
    redis,
    storage: createMemoryStorage(),
    documentQueue: noopDocumentQueue,
    rateLimiter: noopRateLimiter,
    embedder: createTopicEmbeddings([["refund"]]),
    agentModel,
  });

// A run that paused for approval of a note, through the API, as in ADR-018.
async function pausedRun() {
  const { owner, orgId } = await orgOwnedByNewUser();
  const notes = await createWorkspace(db, orgId, owner.userId, { name: "Notes", visibility: "organization" });
  const app = appWith(createFakeAgent([callTool("save_note", { title: "Summary", content: "Five days." }), say("Saved.")]));
  const base = `/api/v1/organizations/${orgId}/agents`;
  const agent = await request(app)
    .post(base)
    .set(as(owner.token))
    .send({ name: "Writer", instructions: "Write notes.", tools: ["save_note"], workspaceId: notes.id });
  const agentId = agent.body.data.agent.id as string;
  const run = await request(app).post(`${base}/${agentId}/runs`).set(as(owner.token)).send({ input: "Write a note" });
  expect(run.body.data.run.status).toBe("awaiting_approval");
  return { app, owner, base, agentId, runId: run.body.data.run.id as string };
}

// Moves a run and its steps back in time, as if it had been sitting there that long.
async function age(runId: string, ms: number) {
  const ago = sql`now() - ${`${ms} milliseconds`}::interval`;
  await db.update(agentRuns).set({ startedAt: ago }).where(eq(agentRuns.id, runId));
  await db.update(agentRunSteps).set({ createdAt: ago }).where(eq(agentRunSteps.runId, runId));
}

const runRow = async (id: string) => (await db.select().from(agentRuns).where(eq(agentRuns.id, id)))[0]!;
const stepsOf = (id: string) => db.select().from(agentRunSteps).where(eq(agentRunSteps.runId, id)).orderBy(agentRunSteps.position);

beforeAll(async () => {
  await assertDatabaseReady(pool);
  await seedPermissions(db);
});
afterAll(async () => {
  await cleanup();
  await pool.end();
});

describe("an approval nobody answers", () => {
  it("expires after a day: the run fails, the step says so, and the saved state is gone", async () => {
    const { runId } = await pausedRun();
    expect((await runRow(runId)).state).not.toBeNull(); // holds what the agent read
    await age(runId, 25 * HOUR);

    await sweepAgentRuns(db);

    expect(await runRow(runId)).toMatchObject({ status: "failed", error: "APPROVAL_EXPIRED", state: null });
    expect((await runRow(runId)).finishedAt).not.toBeNull();
    const pending = (await stepsOf(runId)).find((s) => s.tool === "save_note");
    expect(pending).toMatchObject({ approval: "expired", decidedBy: null });
    expect(pending!.decidedAt).not.toBeNull();
  });

  it("cannot be approved once expired", async () => {
    const { app, owner, base, agentId, runId } = await pausedRun();
    await age(runId, 25 * HOUR);
    await sweepAgentRuns(db);

    const res = await request(app).post(`${base}/${agentId}/runs/${runId}/decision`).set(as(owner.token)).send({ approve: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RUN_NOT_AWAITING_APPROVAL");
  });

  it("is left alone within the day, and once someone has decided", async () => {
    const waiting = await pausedRun();
    await age(waiting.runId, 23 * HOUR);
    const decided = await pausedRun();
    await request(decided.app).post(`${decided.base}/${decided.agentId}/runs/${decided.runId}/decision`).set(as(decided.owner.token)).send({ approve: true });

    await sweepAgentRuns(db);

    expect((await runRow(waiting.runId)).status).toBe("awaiting_approval");
    expect((await runRow(decided.runId)).status).toBe("completed");
  });
});

describe("a run whose process stopped", () => {
  it("is closed after ten quiet minutes, counting from its last step", async () => {
    const { runId } = await pausedRun();
    // As if the API had claimed it (someone approved) and then died before finishing.
    await db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, runId));
    await age(runId, 11 * 60_000);

    await sweepAgentRuns(db);

    expect(await runRow(runId)).toMatchObject({ status: "failed", error: "RUN_ABANDONED", state: null });
  });

  it("is not a run that is still working: a step or a decision in the last ten minutes keeps it", async () => {
    const recentStep = await pausedRun();
    await db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, recentStep.runId));
    await age(recentStep.runId, 30 * 60_000);
    await db.insert(agentRunSteps).values({ runId: recentStep.runId, position: 9, kind: "model", durationMs: 1 });

    const justDecided = await pausedRun();
    await db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, justDecided.runId));
    await age(justDecided.runId, 30 * 60_000);
    // Claimed and decided a moment ago: its pending step now carries the decision time.
    await db.update(agentRunSteps).set({ approval: "approved", decidedAt: new Date() }).where(eq(agentRunSteps.runId, justDecided.runId));

    await sweepAgentRuns(db);

    expect((await runRow(recentStep.runId)).status).toBe("running");
    expect((await runRow(justDecided.runId)).status).toBe("running");
  });
});
