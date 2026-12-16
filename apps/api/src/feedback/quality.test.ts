import { describe, it, expect } from "vitest";
import { groupQuestions, questionKey } from "./quality.js";

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 16, 12, minutes));
const w = (id: string) => ({ id, name: id.toUpperCase() });

describe("questionKey", () => {
  it("treats case, spacing and closing punctuation as the same question", () => {
    expect(questionKey("  What is the  Parental leave policy?? ")).toBe(questionKey("what is the parental leave policy"));
    expect(questionKey("Leave for parents?")).not.toBe(questionKey("Parental leave?"));
  });
});

describe("groupQuestions", () => {
  it("groups repeats, most asked first, keeping the latest wording and every workspace searched", () => {
    const groups = groupQuestions([
      { question: "Parental leave?", askedAt: at(30), searched: [w("hr")] },
      { question: "Who approves travel?", askedAt: at(20), searched: [w("ops")] },
      { question: "parental leave", askedAt: at(10), searched: [w("ops"), w("hr")] },
      { question: null, askedAt: at(5), searched: null },
    ]);
    expect(groups).toEqual([
      { question: "Parental leave?", count: 2, lastAskedAt: at(30), searched: [w("hr"), w("ops")] },
      { question: "Who approves travel?", count: 1, lastAskedAt: at(20), searched: [w("ops")] },
    ]);
  });

  it("breaks a tie in count by the most recent", () => {
    const groups = groupQuestions([
      { question: "B?", askedAt: at(20), searched: [] },
      { question: "A?", askedAt: at(10), searched: [] },
    ]);
    expect(groups.map((g) => g.question)).toEqual(["B?", "A?"]);
  });
});
