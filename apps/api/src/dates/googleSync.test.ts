import { describe, expect, it } from "vitest";
import { planEvents } from "./calendar.js";
import { googleEventId, toGoogleEvent } from "./googleSync.js";

type Event = Parameters<typeof planEvents>[1][number];
const base: Event = { id: "0f6c3a52-1b7e-4c1a-9a4e-2d3b5c6d7e8f", title: "t", date: null, weekday: null, repeatsWeekly: false, endDate: null, startTime: null, endTime: null, location: null, quote: "q" };
const term = { timeZone: "Europe/London", termStart: "2027-01-11", termEnd: "2027-04-30" };
const google = (over: Partial<Event>) => toGoogleEvent(planEvents(term, [{ ...base, ...over }], "Timetable.pdf")[0]!, "Europe/London");

describe("events as Google Calendar takes them", () => {
  it("keeps a weekly class in the person's time zone, repeating until the term ends", () => {
    expect(google({ title: "Chemistry", weekday: 1, repeatsWeekly: true, startTime: "09:00", endTime: "11:00", location: "B12" })).toEqual({
      id: "0f6c3a521b7e4c1a9a4e2d3b5c6d7e8f",
      summary: "Chemistry",
      location: "B12",
      description: 'From "Timetable.pdf": "q"',
      start: { dateTime: "2027-01-11T09:00:00", timeZone: "Europe/London" },
      end: { dateTime: "2027-01-11T11:00:00", timeZone: "Europe/London" },
      recurrence: ["RRULE:FREQ=WEEKLY;UNTIL=20270430T225959Z"],
    });
  });

  it("takes times as the database keeps them, with seconds", () => {
    expect(google({ date: "2027-02-26", startTime: "14:00:00", endTime: "15:30:00" })).toMatchObject({
      start: { dateTime: "2027-02-26T14:00:00" },
      end: { dateTime: "2027-02-26T15:30:00" },
    });
    expect(google({ date: "2027-02-26", startTime: "14:00:00" }).end).toEqual({ dateTime: "2027-02-26T15:00:00", timeZone: "Europe/London" });
  });

  it("gives a timed event without an end one hour, across midnight if need be", () => {
    expect(google({ date: "2027-02-26", startTime: "23:30" }).end).toEqual({ dateTime: "2027-02-27T00:30:00", timeZone: "Europe/London" });
  });

  it("ends an all-day event the day after its last day, as Google expects", () => {
    expect(google({ date: "2027-05-03", endDate: "2027-05-21" })).toMatchObject({ start: { date: "2027-05-03" }, end: { date: "2027-05-22" } });
    expect(google({ date: "2027-02-26" })).toMatchObject({ start: { date: "2027-02-26" }, end: { date: "2027-02-27" } });
  });

  it("uses ids Google accepts: 5 or more of a–v and 0–9", () => {
    expect(googleEventId(base.id)).toMatch(/^[a-v0-9]{5,1024}$/);
  });
});
