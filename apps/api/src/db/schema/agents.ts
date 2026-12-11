import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { documentChunks, documents } from "./documents.js";
import { organizationMembers, organizations, timestamps, users } from "./identity.js";
import { workspaces } from "./workspaces.js";

/* ───────────── agents ───────────── */
// A saved assistant: instructions and the tools it may use. Shared with the whole
// organization; whoever runs it does so with their own permissions, never the author's.
export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    instructions: text("instructions").notNull(),
    // null: every workspace the person running it can see
    workspaceId: uuid("workspace_id"),
    // Names from agents/tools.ts. Text, not an enum, so adding a tool needs no migration;
    // the API validates them.
    tools: text("tools").array().notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("agents_organization_id_idx").on(t.organizationId),
    index("agents_workspace_id_idx").on(t.workspaceId),
    // Deleting the workspace deletes the agents scoped to it: they could only ever fail.
    foreignKey({
      name: "agents_workspace_same_org_fk",
      columns: [t.workspaceId, t.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
    }).onDelete("cascade"),
  ],
);

// queued: started by a trigger, waiting for the worker. running: the loop is going. awaiting_approval: paused until the person approves or rejects
// an action. interrupted: the person left before it finished.
export const agentRunStatus = pgEnum("agent_run_status", ["queued", "running", "awaiting_approval", "completed", "interrupted", "failed"]);

/* ───────────── agent_runs ───────────── */
// One task given to an agent. Private to the person who ran it, like a conversation.
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    input: text("input").notNull(),
    status: agentRunStatus("status").notNull().default("running"),
    output: text("output"),
    // Why it failed, as an error code (AI_BUSY, AI_PROVIDER_ERROR...).
    error: text("error"),
    model: text("model"),
    // Totals over every model call of the run.
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    // While paused for approval: everything needed to carry on (see RunState in agents/runAgent.ts).
    // Cleared when the run ends: it holds passage text, which must not outlive its document.
    state: jsonb("state"),
    // The new document a trigger started this run for; null for runs a person started.
    documentId: uuid("document_id").references(() => documents.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("agent_runs_agent_user_started_idx").on(t.agentId, t.userId, t.startedAt),
    // A document is handled once per agent, however often it is processed again.
    uniqueIndex("agent_runs_agent_document_uq").on(t.agentId, t.documentId).where(sql`${t.documentId} is not null`),
    index("agent_runs_document_id_idx").on(t.documentId),
    // Leaving the organization deletes your runs there (see conversations).
    foreignKey({
      name: "agent_runs_org_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
  ],
);

export const agentTriggerEvent = pgEnum("agent_trigger_event", ["document_ready"]);

/* ───────────── agent_triggers ───────────── */
// Runs an agent by itself when something happens: today, when a new document in the agent's
// workspace is ready. One per agent. It runs as the person who turned it on, with their
// permissions as they are at the time of each run, and its runs are theirs: they see them
// and approve what the agent wants to change.
export const agentTriggers = pgTable(
  "agent_triggers",
  {
    agentId: uuid("agent_id")
      .primaryKey()
      .references(() => agents.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    event: agentTriggerEvent("event").notNull().default("document_ready"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Leaving the organization turns off your triggers: nobody would be there to run them as.
    foreignKey({
      name: "agent_triggers_org_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
  ],
);

export const agentStepKind = pgEnum("agent_step_kind", ["model", "tool"]);
// Only for tools that change something. null: the tool needs no approval.
export const approvalStatus = pgEnum("approval_status", ["pending", "approved", "rejected", "expired"]);

/* ───────────── agent_run_steps ───────────── */
// What the agent did, in order: each model call and each tool call. This is the trace a
// person reads to see how an answer was reached, and what we read when it goes wrong.
export const agentRunSteps = pgTable(
  "agent_run_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    position: integer("position").notNull(), // 0, 1, 2... within the run
    kind: agentStepKind("kind").notNull(),
    // model steps: any text the model wrote alongside its tool calls
    text: text("text"),
    // tool steps: what was called with what, and what came back (or the error)
    tool: text("tool"),
    args: jsonb("args"),
    result: jsonb("result"),
    error: text("error"),
    durationMs: integer("duration_ms").notNull(),
    approval: approvalStatus("approval"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("agent_run_steps_run_position_uq").on(t.runId, t.position),
    // One action waits for a decision at a time, so "approve" can never mean two things.
    uniqueIndex("agent_run_steps_one_pending_uq").on(t.runId).where(sql`${t.approval} = 'pending'`),
    check("agent_run_steps_tool_named", sql`${t.kind} <> 'tool' or ${t.tool} is not null`),
    // A decision records who made it and when; a pending one has neither.
    check(
      "agent_run_steps_decided",
      sql`(${t.approval} is null or ${t.approval} = 'pending') = (${t.decidedAt} is null)`,
    ),
  ],
);

/* ───────────── agent_run_citations ───────────── */
// The run's answer cites [1], [2]... like a chat answer; same rules (see citations).
export const agentRunCitations = pgTable(
  "agent_run_citations",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    chunkId: uuid("chunk_id").references(() => documentChunks.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.number] }), index("agent_run_citations_chunk_id_idx").on(t.chunkId)],
);
