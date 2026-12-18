import type { AgentRun, AgentStep, RunStatus, ToolName } from "./types";

// Turns a run's trace (ADR-017) into what a person reads: one line per tool call, in the
// product's words, never the raw tool name or JSON.
export type StepIcon = "search" | "read" | "calculate" | "note" | "error";

export interface StepLine {
  position: number;
  icon: StepIcon;
  text: string; // "Searched “refund approval”"
  detail: string | null; // "6 passages", or what went wrong
  failed: boolean;
  approval: AgentStep["approval"];
  note: { title: string; content: string; workspace: string | null } | null; // save_note only
}

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
const quote = (text: string) => `“${text.length > 80 ? `${text.slice(0, 79)}…` : text}”`;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// The loop's own error codes, as sentences. Anything else is the tool's own message, which
// is already written for people (and for the model).
function stepError(error: string): string {
  if (error === "TOOL_LIMIT") return "Skipped: the run had used all its tool calls";
  if (error === "REJECTED") return "You declined this";
  return error;
}

// Model steps carry no tool, and only rarely text: the trace shows what the agent did.
export function describeSteps(steps: AgentStep[]): StepLine[] {
  return steps.filter((s) => s.kind === "tool").map(describeStep);
}

export function describeStep(step: AgentStep): StepLine {
  const args = step.args ?? {};
  const result = step.result ?? {};
  const base = {
    position: step.position,
    failed: step.error !== null && step.approval !== "rejected",
    approval: step.approval,
    detail: step.error ? stepError(step.error) : null,
    note: null,
  };
  switch (step.tool as ToolName) {
    case "search_documents": {
      const results = Array.isArray(result.results) ? result.results.length : null;
      return {
        ...base,
        icon: step.error ? "error" : "search",
        text: `Searched ${quote(str(args.query) ?? "the documents")}`,
        detail: base.detail ?? (results === null ? null : results === 0 ? "Nothing matched" : count(results, "passage", "passages")),
      };
    }
    case "read_document": {
      const doc = result.document as { name?: string } | undefined;
      const parts = Array.isArray(result.parts) ? result.parts.length : 0;
      return {
        ...base,
        icon: step.error ? "error" : "read",
        text: doc?.name ? `Read ${doc.name}` : "Tried to read a document",
        detail: base.detail ?? (result.nextPart != null ? `${count(parts, "part", "parts")}, more left` : count(parts, "part", "parts")),
      };
    }
    case "calculate_table": {
      const doc = result.document as { name?: string } | undefined;
      const of = str(args.column);
      const what = { sum: "Added up", average: "Averaged", count: "Counted", highest: "Found the highest", lowest: "Found the lowest", list: "Listed" }[str(args.operation) ?? ""];
      return {
        ...base,
        icon: step.error ? "error" : "calculate",
        text: step.error || !what ? "Tried to work something out" : `${what} ${of ? quote(of) : "rows"}${doc?.name ? ` in ${doc.name}` : ""}`,
      };
    }
    case "save_note": {
      const title = str(args.title) ?? "Untitled";
      const workspace = (result.workspace as { name?: string } | undefined)?.name ?? null;
      const verb =
        step.approval === "approved" && !step.error ? "Saved note" : step.approval === "pending" ? "Wants to save note" : "Save note";
      return {
        ...base,
        icon: step.error && step.approval !== "rejected" ? "error" : "note",
        text: `${verb} ${quote(title)}${workspace ? ` to ${workspace}` : ""}`,
        detail: step.approval === "expired" ? "Expired: nobody decided within a day" : base.detail,
        note: { title, content: str(args.content) ?? "", workspace },
      };
    }
    default:
      return {
        ...base,
        icon: "error",
        text: `Called ${step.tool ?? "a tool"}`,
        detail: base.detail,
      };
  }
}

export const STATUS_LABEL: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  awaiting_approval: "Waiting for you",
  completed: "Done",
  interrupted: "Stopped",
  failed: "Failed",
};

const ERRORS: Record<string, string> = {
  AI_BUSY: "The AI is busy. Try again in a minute.",
  AI_PROVIDER_ERROR: "The AI could not finish this run.",
  AGENT_TIMEOUT: "The run took longer than 90 seconds and was stopped.",
  NO_ANSWER: "The agent finished without writing an answer.",
  APPROVAL_EXPIRED: "The action waited more than a day without a decision, so the run was stopped.",
  RUN_ABANDONED: "The server stopped while this was running, so the run was closed.",
  TRIGGER_NOT_ALLOWED: "It did not start: the person it runs as may no longer run agents.",
  AGENT_UNAVAILABLE: "It did not start: the agent was out of reach of the person it runs as.",
};

// Why a run did not complete, in a sentence; null when there is nothing to explain.
export function runProblem(run: AgentRun): string | null {
  if (run.status === "failed") return ERRORS[run.error ?? ""] ?? "Something went wrong during this run.";
  if (run.status === "interrupted") return "Stopped before it finished.";
  // Not "or it crashed": runs whose server stopped are closed within minutes (RUN_ABANDONED).
  if (run.status === "running") return "Still running.";
  if (run.status === "queued") return "Waiting to start.";
  return null;
}

// What a run was about, for a list. A triggered run's task is generated (see the API's
// triggerInput), so it shows the document's name instead.
export function runLabel(run: Pick<AgentRun, "input" | "documentId">): string {
  if (!run.documentId) return run.input;
  const name = /"(.+)" \(document id /.exec(run.input)?.[1];
  return name ? `New document: ${name}` : run.input;
}

// "just now", "4m", "3h", "2d", then a date. Compact, for lists.
export function relativeTime(iso: string, now: Date = new Date()): string {
  const seconds = Math.max(0, (now.getTime() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d`;
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
}

export const TOOL_INFO: Record<ToolName, { label: string; hint: string }> = {
  search_documents: {
    label: "Search documents",
    hint: "Finds passages by meaning and by keyword.",
  },
  read_document: {
    label: "Read a document",
    hint: "Reads one document from start to end, for summaries.",
  },
  calculate_table: {
    label: "Work out totals",
    hint: "Adds up, counts and ranks every row of a spreadsheet.",
  },
  save_note: {
    label: "Save notes",
    hint: "Saves a note as a new document. Asks you before each one.",
  },
};
