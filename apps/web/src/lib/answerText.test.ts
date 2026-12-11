import { describe, expect, it } from "vitest";
import { answerPieces, citedNumbers } from "./answerText";

const sources = (count: number) => (n: number) => n >= 1 && n <= count;

describe("answerPieces", () => {
  it("finds citations in all three forms the model writes", () => {
    expect(answerPieces("Run tests [1]. Docker [2][3] and [1, 4].", sources(4))).toEqual([
      { type: "text", text: "Run tests " },
      { type: "cite", numbers: [1] },
      { type: "text", text: ". Docker " },
      { type: "cite", numbers: [2] },
      { type: "cite", numbers: [3] },
      { type: "text", text: " and " },
      { type: "cite", numbers: [1, 4] },
      { type: "text", text: "." },
    ]);
  });

  it("leaves numbers with no source as written, and drops them from a list", () => {
    expect(answerPieces("See [9] and [2, 9].", sources(2))).toEqual([
      { type: "text", text: "See [9] and " },
      { type: "cite", numbers: [2] },
      { type: "text", text: "." },
    ]);
  });

  it("separates code blocks, including one still being streamed", () => {
    expect(answerPieces("Run:\n```bash\npnpm test\n```\nDone [1].", sources(1))).toEqual([
      { type: "text", text: "Run:\n" },
      { type: "code", text: "pnpm test" },
      { type: "text", text: "\nDone " },
      { type: "cite", numbers: [1] },
      { type: "text", text: "." },
    ]);
    expect(answerPieces("Run:\n```bash\npnpm te", sources(1))).toEqual([
      { type: "text", text: "Run:\n" },
      { type: "code", text: "pnpm te" },
    ]);
  });

  it("keeps markup as text, never as HTML", () => {
    const hostile = '<img src=x onerror="alert(1)"> [1]';
    expect(answerPieces(hostile, sources(1))[0]).toEqual({ type: "text", text: '<img src=x onerror="alert(1)"> ' });
  });
});

describe("citedNumbers", () => {
  it("lists each cited source once, in order, ignoring code and unknown numbers", () => {
    const text = "Run it [3][1]. Then [1, 2].\n```\nx = [4]\n```\nSee [9].";
    expect(citedNumbers(text, (n) => n <= 5)).toEqual([1, 2, 3]);
  });
});
