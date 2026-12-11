import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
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
import { createAgentBody, runAgentBody, updateAgentBody } from "../../agents/agents.schemas.js";
import { runAgent, type AgentDeps } from "../../agents/runAgent.js";
import type { Database } from "../../db/client.js";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import { AppError, NotFoundError } from "../../types/errors.js";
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

const toPublicAgent = (a: Agent) => ({
  id: a.id,
  name: a.name,
  description: a.description,
  instructions: a.instructions,
  workspaceId: a.workspaceId,
  tools: a.tools,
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

  router.get("/", async (_req, res) => {
    const agents = await listAgents(db, viewerOf(res));
    res.status(200).json({ success: true, data: { agents: agents.map(toPublicAgent) } });
  });

  router.post("/", requirePermission("agent.create"), validate({ body: createAgentBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof createAgentBody }>;
    const viewer = viewerOf(res);
    await checkWorkspace(db, viewer, body.workspaceId);
    const agent = await insertAgent(db, {
      organizationId: viewer.organizationId,
      name: body.name,
      description: body.description ?? null,
      instructions: body.instructions,
      workspaceId: body.workspaceId ?? null,
      tools: body.tools,
      createdBy: viewer.userId,
    });
    res.status(201).json({ success: true, data: { agent: toPublicAgent(agent) } });
  });

  router.get("/:agentId", async (req, res) => {
    const agent = await loadAgent(req, res);
    res.status(200).json({ success: true, data: { agent: toPublicAgent(agent) } });
  });

  router.patch("/:agentId", requirePermission("agent.create"), validate({ body: updateAgentBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof updateAgentBody }>;
    const agent = await loadAgent(req, res);
    await checkWorkspace(db, viewerOf(res), body.workspaceId);
    const updated = await updateAgent(db, agent.id, body);
    if (!updated) throw agentNotFound(); // deleted in between
    res.status(200).json({ success: true, data: { agent: toPublicAgent(updated) } });
  });

  router.delete("/:agentId", requirePermission("agent.create"), async (req, res) => {
    const agent = await loadAgent(req, res);
    await deleteAgent(db, agent.id);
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
