import { describe, it, expect } from "vitest";
import { fuseRankings } from "./fuse.js";

describe("fuseRankings", () => {
  it("ranks what both lists agree on above a single first place", () => {
    const scores = fuseRankings([
      ["a", "b", "c"],
      ["d", "b", "e"],
    ]);
    expect([...scores.keys()].slice(0, 3)).toEqual(["b", "a", "d"]);
    expect(scores.get("b")).toBeCloseTo(2 / 62);
    expect(scores.get("a")).toBeCloseTo(1 / 61);
  });

  it("handles an empty list", () => {
    expect([...fuseRankings([[], ["x", "y"]]).keys()]).toEqual(["x", "y"]);
  });
});
