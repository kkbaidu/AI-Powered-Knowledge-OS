import { describe, expect, it } from "vitest";
import type { ChatEvent, ChatModel, ChatRequest } from "../ai/chat.js";
import { planCalculation, readPlan, type FoundTable } from "./calculate.js";
import { QueryError } from "./query.js";

const blank = { conditions: [], operation: "sum", table: "T1", column: "Rent", filters: [], groupBy: null, limit: null };
const table: FoundTable = {
  columns: [
    { name: "Town", kind: "text" },
    { name: "Rent", kind: "number", unit: { before: "$", after: "" } },
  ],
  sheet: "Branches",
  foundBy: "c1",
  document: { id: "d", name: "rents.xlsx" },
  rows: [
    { n: 2, v: ["Accra", 100], chunkId: "c1" },
    { n: 3, v: ["Tema", 50], chunkId: "c2" },
  ],
};

// Writes one plan after another, and keeps what it was asked.
function planner(...plans: object[]) {
  const requests: ChatRequest[] = [];
  const model: ChatModel = {
    model: "fake",
    async *stream(request): AsyncIterable<ChatEvent> {
      requests.push(request);
      yield { type: "text", text: JSON.stringify(plans[requests.length - 1]) };
      yield { type: "usage", inputTokens: 10, outputTokens: 1 };
    },
  };
  const plan = (question = "Rent in Tema?") => planCalculation(model, question, [table], [], new AbortController().signal);
  return { plan, requests };
}

describe("reading a plan", () => {
  it("refuses one that forgot a condition, which would count every row", () => {
    expect(() => readPlan(JSON.stringify({ ...blank, conditions: ["in Tema"] }))).toThrow(QueryError);
    expect(readPlan(JSON.stringify({ ...blank, conditions: ["in Tema"], filters: [{ column: "Town", test: "equals", value: "Tema" }] }))).toMatchObject({ table: 0 });
  });

  it("does nothing when nothing is to be worked out", () => {
    expect(readPlan(JSON.stringify({ ...blank, operation: "none" }))).toBeNull();
    expect(readPlan(JSON.stringify({ ...blank, table: null }))).toBeNull();
  });
});

describe("working out a figure", () => {
  it("says what was wrong and takes a second plan", async () => {
    const { plan, requests } = planner({ ...blank, conditions: ["in Tema"] }, { ...blank, conditions: ["in Tema"], filters: [{ column: "Town", test: "equals", value: "Tema" }] });
    const { worked, usage } = await plan();
    expect(requests[1]!.messages.at(-1)!.text).toContain("could not be used: a condition without a filter");
    expect(worked).toMatchObject({ foundBy: "c1", chunkId: "c2", section: "Branches, worked out by Atlas from every row" });
    expect(worked!.text).toBe("Total of Rent, where Town is Tema\nResult: $50\nWorked out from 1 of the table's 2 rows; all 2 were checked.\nThe rows:\nRow | Town | Rent\n3 | Tema | $50");
    expect(usage).toEqual({ inputTokens: 20, outputTokens: 2 }); // both tries are paid for
  });

  it("gives up after two", async () => {
    const bad = { ...blank, column: "Cost" };
    const { plan, requests } = planner(bad, bad, blank);
    expect((await plan()).worked).toBeNull();
    expect(requests).toHaveLength(2);
  });

  it("offers the model only names that exist", async () => {
    const { plan, requests } = planner(blank);
    await plan();
    const { properties } = requests[0]!.responseSchema as { properties: Record<string, { enum?: string[] }> };
    expect([properties.table!.enum, properties.column!.enum]).toEqual([["T1"], ["Town", "Rent"]]);
  });
});
