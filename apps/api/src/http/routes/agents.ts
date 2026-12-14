import { recordAudit } from "../../audit/audit.js";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  claimPausedRun,
  deleteAgent,
  findAgent,
  findRun,
  insertAgent,
  listAgents,
  listRuns,
  listSteps,
  runCitations,
  updateAgent,
  type Agent,
  type AgentRun,
  type AgentRunStep,
} from "../../agents/agents.repository.js";
import { createAgentBody, decisionBody, runAgentBody, updateAgentBody } from "../../agents/agents.schemas.js";
import { continueRun, runAgent, type AgentDeps } from "../../agents/runAgent.js";
import { removeTrigger, setTrigger, triggersFor, type AgentTrigger } from "../../agents/triggers.repository.js";
import type { Database } from "../../db/client.js";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import { AppError, BusinessRuleError, NotFoundError } from "../../types/errors.js";
import { findVisibleWorkspace, type WorkspaceViewer } from "../../workspaces/workspaces.repository.js";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { rateLimit, type RateLimitRuleSpec } from "../middleware/rateLimit.js";
import { validate, type Validated } from "../middleware/validate.js";

// A run can make several model calls and searches, so it is limited harder than chat.
export const AGENT_RUN_RATE_LIMIT: RateLimitRuleSpec = {
  name: "agent-run",
  limit: 5,
  windowSeconds: 60,
  key: (_req, res) => getAuth(res).userId,
};

const agentNotFound = () => new NotFoundError("Agent not found", "AGENT_NOT_FOUND");
const runNotFound = () => new NotFoundError("Run not found", "AGENT_RUN_NOT_FOUND");
const workspaceNotFound = () => new NotFoundError("Workspace not found", "WORKSPACE_NOT_FOUND");

function viewerOf(res: Response): WorkspaceViewer {
  const { organizationId, permissions } = getMembership(res);
  return { organizationId, permissions, userId: getAuth(res).userId };
}

// trigger: whether the agent runs by itself, and whether as the person asking (whose runs
// they will see). Who else it runs as is not shown: runs are private (ADR-020).
const toPublicAgent = (a: Agent, trigger: AgentTrigger | undefined, viewer: WorkspaceViewer) => ({
  id: a.id,
  name: a.name,
  description: a.description,
  instructions: a.instructions,
  workspaceId: a.workspaceId,
  tools: a.tools,
  trigger: trigger ? { event: trigger.event, runsAsYou: trigger.userId === viewer.userId } : null,
  createdBy: a.createdBy,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

const toPublicRun = (r: AgentRun) => ({
  id: r.id,
  agentId: r.agentId,
  input: r.input,
  status: r.status,
  output: r.output,
  error: r.error,
  documentId: r.documentId, // set when a trigger started the run for a new document
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
});

const toPublicStep = (s: AgentRunStep) => ({
  position: s.position,
  kind: s.kind,
  text: s.text,
  tool: s.tool,
  args: s.args,
  result: s.result,
  error: s.error,
  durationMs: s.durationMs,
  approval: s.approval, // null, or pending / approved / rejected / expired
  decidedAt: s.decidedAt,
});

export type AgentsRouterDeps = Omit<AgentDeps, "agentModel"> & { agentModel?: AgentDeps["agentModel"]; rateLimiter: RateLimiter };

// Mounted at /organizations/:organizationId/agents, behind requireMembership.
// agent.execute: see and run agents. agent.create: also create, change and delete them.
export function agentsRouter(deps: AgentsRouterDeps): Router {
  const { db } = deps;
  const router = Router();
  router.use(requirePermission("agent.execute"));

  async function loadAgent(req: Request, res: Response): Promise<Agent> {
    const id = z.uuid().safeParse(req.params.agentId);
    const agent = id.success ? await findAgent(db, viewerOf(res), id.data) : null;
    if (!agent) throw agentNotFound();
    return agent;
  }

  async function publicAgent(agent: Agent, viewer: WorkspaceViewer) {
    return toPublicAgent(agent, (await triggersFor(db, [agent.id])).get(agent.id), viewer);
  }

  router.get("/", async (_req, res) => {
    const viewer = viewerOf(res);
    const agents = await listAgents(db, viewer);
    const triggers = await triggersFor(db, agents.map((a) => a.id));
    res.status(200).json({ success: true, data: { agents: agents.map((a) => toPublicAgent(a, triggers.get(a.id), viewer)) } });
  });

  router.post("/", requirePermission("agent.create"), validate({ body: createAgentBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof createAgentBody }>;
    const viewer = viewerOf(res);
    await checkWorkspace(db, viewer, body.workspaceId);
    const agent = await db.transaction(async (tx) => {
      const created = await insertAgent(tx, {
        organizationId: viewer.organizationId,
        name: body.name,
        description: body.description ?? null,
        instructions: body.instructions,
        workspaceId: body.workspaceId ?? null,
        tools: body.tools,
        createdBy: viewer.userId,
      });
      await recordAudit(tx, {
        organizationId: viewer.organizationId,
        actorId: viewer.userId,
        action: "agent.created",
        target: { type: "agent", id: created.id },
        metadata: { name: created.name, workspaceId: created.workspaceId, tools: created.tools },
      });
      return created;
    });
    res.status(201).json({ success: true, data: { agent: await publicAgent(agent, viewer) } });
  });

  router.get("/:agentId", async (req, res) => {
    const agent = await loadAgent(req, res);
    res.status(200).json({ success: true, data: { agent: await publicAgent(agent, viewerOf(res)) } });
  });

  router.patch("/:agentId", requirePermission("agent.create"), validate({ body: updateAgentBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof updateAgentBody }>;
    const agent = await loadAgent(req, res);
    await checkWorkspace(db, viewerOf(res), body.workspaceId);
    // A trigger watches the agent's workspace; without one it would watch nothing.
    if (body.workspaceId === null && (await triggersFor(db, [agent.id])).has(agent.id)) {
      throw new BusinessRuleError("Turn off running on new documents before removing the agent's workspace", "TRIGGER_NEEDS_WORKSPACE");
    }
    const viewer = viewerOf(res);
    const updated = await db.transaction(async (tx) => {
      const row = await updateAgent(tx, agent.id, body);
      if (row) {
        await recordAudit(tx, {
          organizationId: viewer.organizationId,
          actorId: viewer.userId,
          action: "agent.updated",
          target: { type: "agent", id: agent.id },
          // Which fields, and the tools in full: they decide what the agent may do. The
          // instructions' text is not copied here.
          metadata: { name: row.name, fields: Object.keys(body).sort(), tools: row.tools },
        });
      }
      return row;
    });
    if (!updated) throw agentNotFound(); // deleted in between
    res.status(200).json({ success: true, data: { agent: await publicAgent(updated, viewerOf(res)) } });
  });

  // Run by itself whenever a new document in the agent's workspace is ready, as the caller
  // (ADR-020). Changing the agent needs agent.create; the runs read documents as the caller,
  // so document.read too, as for running it by hand.
  router.put("/:agentId/trigger", requirePermission("agent.create"), requirePermission("document.read"), async (req, res) => {
    const agent = await loadAgent(req, res);
    if (!agent.workspaceId) {
      throw new BusinessRuleError("Only an agent that works in one workspace can run on its new documents", "AGENT_NEEDS_WORKSPACE");
    }
    const viewer = viewerOf(res);
    await db.transaction(async (tx) => {
      await setTrigger(tx, { agentId: agent.id, organizationId: viewer.organizationId, userId: viewer.userId });
      await recordAudit(tx, {
        organizationId: viewer.organizationId,
        actorId: viewer.userId,
        action: "agent.trigger_enabled",
        target: { type: "agent", id: agent.id },
        metadata: { name: agent.name, workspaceId: agent.workspaceId },
      });
    });
    res.status(200).json({ success: true, data: { agent: await publicAgent(agent, viewer) } });
  });

  router.delete("/:agentId/trigger", requirePermission("agent.create"), async (req, res) => {
    const agent = await loadAgent(req, res);
    const viewer = viewerOf(res);
    await db.transaction(async (tx) => {
      if (await removeTrigger(tx, agent.id)) {
        await recordAudit(tx, {
          organizationId: viewer.organizationId,
          actorId: viewer.userId,
          action: "agent.trigger_disabled",
          target: { type: "agent", id: agent.id },
          metadata: { name: agent.name },
        });
      }
    });
    res.status(200).json({ success: true, data: { agent: await publicAgent(agent, viewerOf(res)) } });
  });

  router.delete("/:agentId", requirePermission("agent.create"), async (req, res) => {
    const agent = await loadAgent(req, res);
    const viewer = viewerOf(res);
    await db.transaction(async (tx) => {
      await deleteAgent(tx, agent.id);
      await recordAudit(tx, {
        organizationId: viewer.organizationId,
        actorId: viewer.userId,
        action: "agent.deleted",
        target: { type: "agent", id: agent.id },
        metadata: { name: agent.name },
      });
    });
    res.status(204).end();
  });

  // Runs to the end, then answers with the whole run: a few seconds to a minute and a half.
  // Streaming each step can come with a screen that shows them.
  router.post(
    "/:agentId/runs",
    // The tools read documents, so running needs that permission too: a custom role with
    // agent.execute alone must not reach documents through an agent.
    requirePermission("document.read"),
    rateLimit(deps.rateLimiter, [AGENT_RUN_RATE_LIMIT]),
    validate({ body: runAgentBody }),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof runAgentBody }>;
      const agent = await loadAgent(req, res);
      const { agentModel } = deps;
      if (!agentModel) throw new AppError({ code: "AI_UNAVAILABLE", message: "AI agents are not configured", statusCode: 503 });

      // The person gave up waiting: stop paying for a run nobody will read.
      const stop = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) stop.abort();
      });
      const viewer = viewerOf(res);
      const run = await runAgent({ ...deps, agentModel }, viewer, agent, body.input, stop.signal);
      // 201 even when the run failed: the run exists, and its status and error say why.
      res.status(201).json({ success: true, data: await runDetail(db, viewer, run) });
    },
  );

  // The decision on the action a paused run is waiting for, then the rest of the run, as for
  // a new run. Only the person who ran it decides: it acts with their permissions.
  router.post(
    "/:agentId/runs/:runId/decision",
    requirePermission("document.read"),
    rateLimit(deps.rateLimiter, [AGENT_RUN_RATE_LIMIT]),
    validate({ body: decisionBody }),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof decisionBody }>;
      const agent = await loadAgent(req, res);
      const { agentModel } = deps;
      if (!agentModel) throw new AppError({ code: "AI_UNAVAILABLE", message: "AI agents are not configured", statusCode: 503 });
      const id = z.uuid().safeParse(req.params.runId);
      const viewer = viewerOf(res);
      const claimed = id.success ? await claimPausedRun(db, viewer, agent.id, id.data) : null;
      if (!claimed) {
        // Someone's own run that is not waiting (decided already, in another tab) is a 409;
        // anything else is not theirs to know about.
        if (id.success && (await findRun(db, viewer, agent.id, id.data))) {
          throw new BusinessRuleError("This run is not waiting for a decision", "RUN_NOT_AWAITING_APPROVAL");
        }
        throw runNotFound();
      }

      const stop = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) stop.abort();
      });
      const decision = body.approve ? ({ approved: true } as const) : { approved: false as const, reason: body.reason };
      const run = await continueRun({ ...deps, agentModel }, viewer, agent, claimed, decision, stop.signal);
      res.status(200).json({ success: true, data: await runDetail(db, viewer, run) });
    },
  );

  router.get("/:agentId/runs", async (req, res) => {
    const agent = await loadAgent(req, res);
    const runs = await listRuns(db, viewerOf(res), agent.id);
    res.status(200).json({ success: true, data: { runs: runs.map(toPublicRun) } });
  });

  router.get("/:agentId/runs/:runId", async (req, res) => {
    const agent = await loadAgent(req, res);
    const id = z.uuid().safeParse(req.params.runId);
    const viewer = viewerOf(res);
    const run = id.success ? await findRun(db, viewer, agent.id, id.data) : null;
    if (!run) throw runNotFound();
    res.status(200).json({ success: true, data: await runDetail(db, viewer, run) });
  });

  return router;
}

async function checkWorkspace(db: Database, viewer: WorkspaceViewer, workspaceId: string | null | undefined) {
  if (workspaceId && !(await findVisibleWorkspace(db, viewer, workspaceId))) throw workspaceNotFound();
}

async function runDetail(db: Database, viewer: WorkspaceViewer, run: AgentRun) {
  const [steps, cited] = await Promise.all([listSteps(db, run.id), runCitations(db, viewer, run.id)]);
  return {
    run: toPublicRun(run),
    steps: steps.map(toPublicStep),
    citations: cited.map((c) => ({
      number: c.number,
      // null when the source was deleted or is no longer visible to this person
      source: c.chunkId
        ? { chunkId: c.chunkId, text: c.text, section: c.section, page: c.page, document: { id: c.documentId, name: c.documentName } }
        : null,
    })),
  };
}
