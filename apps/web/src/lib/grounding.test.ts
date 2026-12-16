import { describe, expect, it } from "vitest";
import { hasUnsupportedDraft, markedRuns, searchedLabel, type Grounding } from "./grounding";

const g = (sentences: Grounding["sentences"], verdict: Grounding["verdict"] = "partial"): Grounding => ({ verdict, sentences, searched: [] });

describe("marking unsupported sentences", () => {
  const text = "Five days [1]. Cash at once [1]. Ask finance.";

  it("cuts the answer around the sentences its sources don't back", () => {
    const runs = markedRuns(text, g([
      { start: 0, end: 14, verdict: "supported" },
      { start: 15, end: 32, verdict: "unsupported" },
      { start: 33, end: 45, verdict: "no_claim" },
    ]));
    expect(runs).toEqual([
      { text: "Five days [1]. ", unsupported: false },
      { text: "Cash at once [1].", unsupported: true },
      { text: " Ask finance.", unsupported: false },
    ]);
    expect(runs.map((r) => r.text).join("")).toBe(text);
  });

  it("leaves the text whole with nothing to mark, no grounding, offsets that don't fit, or code", () => {
    expect(markedRuns(text, null)).toEqual([{ text, unsupported: false }]);
    expect(markedRuns(text, g([{ start: 0, end: 14, verdict: "supported" }]))).toHaveLength(1);
    expect(markedRuns(text, g([{ start: 40, end: 90, verdict: "unsupported" }]))).toEqual([
      { text, unsupported: false },
    ]);
    expect(markedRuns("Run ```x``` [1].", g([{ start: 0, end: 16, verdict: "unsupported" }]))).toHaveLength(1);
  });
});

describe("saying where it searched", () => {
  const ws = (...names: string[]) => names.map((name) => ({ id: name, name }));
  it("names up to three workspaces, then counts", () => {
    expect(searchedLabel(ws("Operations"))).toBe("Operations");
    expect(searchedLabel(ws("Finance", "Operations"))).toBe("Finance and Operations");
    expect(searchedLabel(ws("Finance", "HR", "Operations"))).toBe("Finance, HR and Operations");
    expect(searchedLabel(ws("A", "B", "C", "D"))).toBe("4 workspaces");
    expect(searchedLabel([])).toBe("no workspaces");
  });
});

describe("an unsupported draft", () => {
  it("exists when the AI answered but nothing backed it, not when it said it found nothing", () => {
    expect(hasUnsupportedDraft(g([{ start: 0, end: 5, verdict: "unsupported" }], "not_found"))).toBe(true);
    expect(hasUnsupportedDraft(g([{ start: 0, end: 5, verdict: "no_claim" }], "not_found"))).toBe(false);
    expect(hasUnsupportedDraft(g([], "not_found"))).toBe(false);
  });
});
