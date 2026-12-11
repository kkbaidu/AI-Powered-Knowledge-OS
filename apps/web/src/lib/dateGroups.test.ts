import { describe, expect, it } from "vitest";
import { dateLabel, groupByDate } from "./dateGroups";

const now = new Date(2026, 11, 11, 1, 0); // 11 Dec 2026, 1 am local

describe("dateLabel", () => {
  it("counts calendar days, not 24-hour blocks", () => {
    expect(dateLabel(new Date(2026, 11, 11, 0, 30).toISOString(), now)).toBe("Today");
    expect(dateLabel(new Date(2026, 11, 10, 23, 0).toISOString(), now)).toBe("Yesterday");
  });

  it("buckets the last week and month", () => {
    expect(dateLabel(new Date(2026, 11, 6).toISOString(), now)).toBe("Previous 7 days");
    expect(dateLabel(new Date(2026, 10, 20).toISOString(), now)).toBe("Previous 30 days");
  });

  it("names older months, with the year only when it differs", () => {
    expect(dateLabel(new Date(2026, 8, 3).toISOString(), now)).toBe("September");
    expect(dateLabel(new Date(2025, 8, 3).toISOString(), now)).toBe("September 2025");
  });
});

describe("groupByDate", () => {
  it("keeps order and groups neighbours with the same label", () => {
    const items = [
      { id: "a", updatedAt: new Date(2026, 11, 11).toISOString() },
      { id: "b", updatedAt: new Date(2026, 11, 11).toISOString() },
      { id: "c", updatedAt: new Date(2026, 11, 10).toISOString() },
    ];
    expect(groupByDate(items, now).map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ["Today", ["a", "b"]],
      ["Yesterday", ["c"]],
    ]);
  });
});
