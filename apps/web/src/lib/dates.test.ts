import { describe, expect, it } from "vitest";
import { exportProblem, formatDate, groupEvents, when } from "./dates";
import type { ProposedEvent } from "./types";

const event = (over: Partial<ProposedEvent>): ProposedEvent => ({
  id: "e",
  title: "t",
  date: null,
  weekday: null,
  repeatsWeekly: false,
  endDate: null,
  startTime: null,
  endTime: null,
  location: null,
  chunkId: null,
  quote: "q",
  confidence: "high",
  status: "proposed",
  ...over,
});

describe("dates", () => {
  it("says when an event happens", () => {
    expect(when(event({ weekday: 1, repeatsWeekly: true, startTime: "09:00", endTime: "11:00" }))).toBe("Every Monday · 09:00–11:00");
    expect(when(event({ date: "2027-02-26", startTime: "17:00" }))).toBe("Fri 26 Feb 2027 · 17:00");
    expect(when(event({ date: "2027-02-26" }))).toBe("Fri 26 Feb 2027 · All day");
    expect(when(event({ date: "2027-05-03", endDate: "2027-05-14" }))).toBe("Mon 3 May – Fri 14 May 2027");
    expect(when(event({ date: "2027-01-13", repeatsWeekly: true, startTime: "14:00" }))).toBe("Every Wednesday from Wed 13 Jan · 14:00");
    expect(formatDate("2027-01-01")).toBe("Fri 1 Jan 2027"); // never moved a day by the browser's time zone
  });

  it("puts the week's classes first, in order, then dates soonest first", () => {
    const { weekly, dated } = groupEvents([
      event({ id: "late", date: "2027-05-03" }),
      event({ id: "wed", weekday: 3, repeatsWeekly: true }),
      event({ id: "mon-pm", weekday: 1, repeatsWeekly: true, startTime: "14:00" }),
      event({ id: "soon", date: "2027-02-26" }),
      event({ id: "mon-am", weekday: 1, repeatsWeekly: true, startTime: "09:00" }),
    ]);
    expect(weekly.map((e) => e.id)).toEqual(["mon-am", "mon-pm", "wed"]);
    expect(dated.map((e) => e.id)).toEqual(["soon", "late"]);
  });

  it("says what stops the export", () => {
    const term = { termStart: "2027-01-11", termEnd: "2027-04-30" };
    expect(exportProblem(term, [event({ date: "2027-02-26" })])).toMatch(/Tick/);
    expect(exportProblem(term, [event({ date: "2027-02-26", status: "approved" })])).toBeNull();
    const weekly = event({ weekday: 1, repeatsWeekly: true, status: "approved" });
    expect(exportProblem({ termStart: null, termEnd: "2027-04-30" }, [weekly])).toMatch(/term starts/);
    expect(exportProblem({ termStart: "2027-01-11", termEnd: null }, [weekly])).toMatch(/term ends/);
  });
});

describe("back from Google Calendar", () => {
  it("reads where to return to, and why it failed", async () => {
    const { calendarReturn, calendarErrorText } = await import("./calendar");
    expect(calendarReturn("#calendar=connected&org=o&workspace=w&document=d")).toEqual({ to: { organizationId: "o", workspaceId: "w", documentId: "d" }, error: null });
    expect(calendarReturn("#calendar-error=cancelled")).toEqual({ to: null, error: "cancelled" });
    expect(calendarReturn("#drive=connected")).toBeNull();
    expect(calendarErrorText("cancelled")).toMatch(/cancelled/);
    expect(calendarErrorText("anything")).toMatch(/didn't work/);
  });
});
