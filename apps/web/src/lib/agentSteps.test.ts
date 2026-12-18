import { describe, expect, it } from "vitest";
import { describeStep, describeSteps, relativeTime, runLabel, runProblem } from "./agentSteps";
import type { AgentRun, AgentStep } from "./types";

const step = (over: Partial<AgentStep>): AgentStep => ({
  position: 1,
  kind: "tool",
  text: null,
  tool: "search_documents",
  args: {},
  result: null,
  error: null,
  durationMs: 10,
  approval: null,
  decidedAt: null,
  ...over,
});

describe("describing a run's steps", () => {
  it("shows tool calls only, in the product's words", () => {
    const lines = describeSteps([
      step({ position: 0, kind: "model", tool: null }),
      step({
        position: 1,
        args: { query: "refund approval" },
        result: { results: [{}, {}, {}] },
      }),
      step({
        position: 2,
        tool: "read_document",
        args: { documentId: "x" },
        result: { document: { name: "README.md" }, parts: [{}], nextPart: 4 },
      }),
    ]);
    expect(lines.map((l) => [l.icon, l.text, l.detail])).toEqual([
      ["search", "Searched “refund approval”", "3 passages"],
      ["read", "Read README.md", "1 part, more left"],
    ]);
  });

  it("says what was worked out from a spreadsheet", () => {
    const line = (over: Partial<AgentStep>) => describeStep(step({ tool: "calculate_table", result: { document: { name: "rents.csv" } }, ...over }));
    expect(line({ args: { operation: "sum", column: "Rent" } })).toMatchObject({ icon: "calculate", text: "Added up “Rent” in rents.csv" });
    expect(line({ args: { operation: "count" } }).text).toBe("Counted rows in rents.csv");
    expect(line({ args: { operation: "sum", column: "Cost" }, error: "Can't work that out: no column Cost." })).toMatchObject({ icon: "error", text: "Tried to work something out" });
  });

  it("says when nothing matched, and shows a tool's error as written", () => {
    expect(describeStep(step({ args: { query: "x" }, result: { results: [] } })).detail).toBe("Nothing matched");
    const failed = describeStep(step({ tool: "read_document", error: "Document not found." }));
    expect(failed).toMatchObject({
      icon: "error",
      text: "Tried to read a document",
      detail: "Document not found.",
      failed: true,
    });
    expect(describeStep(step({ error: "TOOL_LIMIT" })).detail).toBe("Skipped: the run had used all its tool calls");
  });

  it("describes a note by where it stands", () => {
    const note = (over: Partial<AgentStep>) =>
      describeStep(
        step({
          tool: "save_note",
          args: { title: "API summary", content: "# Rules" },
          ...over,
        }),
      );
    expect(note({ approval: "pending" })).toMatchObject({
      text: "Wants to save note “API summary”",
      note: { title: "API summary", content: "# Rules" },
    });
    expect(
      note({
        approval: "approved",
        result: { workspace: { name: "Handbook" } },
      }).text,
    ).toBe("Saved note “API summary” to Handbook");
    // Declining is the person's choice, not a failure.
    expect(note({ approval: "rejected", error: "REJECTED" })).toMatchObject({
      icon: "note",
      failed: false,
      detail: "You declined this",
    });
    expect(note({ approval: "expired" }).detail).toBe("Expired: nobody decided within a day");
  });

  it("clips a long search to one line", () => {
    expect(describeStep(step({ args: { query: "a".repeat(200) } })).text).toHaveLength(80 + "Searched “”".length);
  });
});

describe("a run's problem", () => {
  const run = (over: Partial<AgentRun>): AgentRun => ({
    id: "r",
    agentId: "a",
    input: "x",
    status: "completed",
    output: "ok",
    error: null,
    documentId: null,
    startedAt: "2026-12-11T10:00:00Z",
    finishedAt: null,
    ...over,
  });
  it("explains failures in a sentence, and is silent when all went well", () => {
    expect(runProblem(run({}))).toBeNull();
    expect(runProblem(run({ status: "awaiting_approval" }))).toBeNull();
    expect(runProblem(run({ status: "failed", error: "AGENT_TIMEOUT" }))).toBe("The run took longer than 90 seconds and was stopped.");
    expect(runProblem(run({ status: "failed", error: "SOMETHING_NEW" }))).toBe("Something went wrong during this run.");
    expect(runProblem(run({ status: "failed", error: "RUN_ABANDONED" }))).toBe("The server stopped while this was running, so the run was closed.");
  });
});

describe("relative time", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  it("is compact", () => {
    expect(relativeTime("2026-12-11T11:59:30Z", now)).toBe("just now");
    expect(relativeTime("2026-12-11T11:56:00Z", now)).toBe("4m");
    expect(relativeTime("2026-12-11T09:00:00Z", now)).toBe("3h");
    expect(relativeTime("2026-12-09T12:00:00Z", now)).toBe("2d");
    expect(relativeTime("2026-12-11T12:00:05Z", now)).toBe("just now"); // a clock slightly ahead
  });
});

describe("a run's label", () => {
  it("names the document for a triggered run, and keeps a person's task as written", () => {
    const input = 'A new document is ready in your workspace: "Refund policy.pdf" (document id 1). Do your task for this document.';
    expect(runLabel({ input, documentId: "1" })).toBe("New document: Refund policy.pdf");
    expect(runLabel({ input: "Summarize the refunds", documentId: null })).toBe("Summarize the refunds");
  });
});
