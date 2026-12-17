import { describe, expect, it } from "vitest";
import { firstWeekday, fold, TermNeededError, toIcs, zonedToUtc } from "./calendar.js";

const base = { weekday: null, repeatsWeekly: false, endDate: null, startTime: null, endTime: null, location: null, quote: "q" };
const now = new Date("2027-01-04T10:00:00Z");

describe("toIcs", () => {
  it("writes a timed event, an all-day span, and a weekly class through the term", () => {
    const ics = toIcs(
      { timeZone: "Europe/London", termStart: "2027-01-11", termEnd: "2027-04-30" },
      [
        { ...base, id: "e1", title: "Coursework due", date: "2027-02-26", startTime: "17:00:00", quote: "Coursework due 26 February, 5pm" },
        { ...base, id: "e2", title: "Final exams", date: "2027-05-03", endDate: "2027-05-14" },
        { ...base, id: "e3", title: "Organic Chemistry", date: null, weekday: 3, repeatsWeekly: true, startTime: "09:00:00", endTime: "11:00:00", location: "Room B12, Main Building" },
      ],
      "Timetable.pdf",
      now,
    );
    const lines = ics.split("\r\n");
    expect(lines[0]).toBe("BEGIN:VCALENDAR");
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(lines).toContain("DTSTART;TZID=Europe/London:20270226T170000");
    expect(lines).toContain("DURATION:PT1H"); // no end time given
    expect(lines).toContain("DTSTAMP:20270104T100000Z");
    // All day, 3 to 14 May: the end date is the day after the last.
    expect(lines).toContain("DTSTART;VALUE=DATE:20270503");
    expect(lines).toContain("DTEND;VALUE=DATE:20270515");
    // Term starts Monday 11 January: the first Wednesday is the 13th. The term ends at
    // 23:59:59 London time on 30 April, which is BST: 22:59:59 UTC.
    expect(lines).toContain("DTSTART;TZID=Europe/London:20270113T090000");
    expect(lines).toContain("DTEND;TZID=Europe/London:20270113T110000");
    expect(lines).toContain("RRULE:FREQ=WEEKLY;UNTIL=20270430T225959Z");
    expect(lines).toContain("LOCATION:Room B12\\, Main Building");
    expect(ics).toContain('DESCRIPTION:From "Timetable.pdf": "Coursework due 26 February\\, 5pm"');
  });

  it("refuses weekly events without the term they repeat in", () => {
    const weekly = { ...base, id: "e", title: "Lab", date: null, weekday: 1, repeatsWeekly: true };
    expect(() => toIcs({ timeZone: "UTC", termStart: null, termEnd: "2027-04-30" }, [weekly], "t", now)).toThrow(TermNeededError);
    expect(() => toIcs({ timeZone: "UTC", termStart: "2027-01-11", termEnd: null }, [weekly], "t", now)).toThrow(TermNeededError);
  });
});

describe("calendar helpers", () => {
  it("find the first weekday from a date", () => {
    expect(firstWeekday("2027-01-11", 1)).toBe("2027-01-11"); // a Monday
    expect(firstWeekday("2027-01-11", 7)).toBe("2027-01-17");
    expect(firstWeekday("2027-01-13", 1)).toBe("2027-01-18");
  });

  it("turn a wall-clock time into UTC, across a clock change", () => {
    expect(zonedToUtc("2027-01-15", "09:00", "Europe/London").toISOString()).toBe("2027-01-15T09:00:00.000Z");
    expect(zonedToUtc("2027-07-15", "09:00", "Europe/London").toISOString()).toBe("2027-07-15T08:00:00.000Z");
    expect(zonedToUtc("2027-07-15", "09:00", "Africa/Accra").toISOString()).toBe("2027-07-15T09:00:00.000Z");
    expect(zonedToUtc("2027-07-15", "09:00", "America/New_York").toISOString()).toBe("2027-07-15T13:00:00.000Z");
  });

  it("fold long lines at 75 bytes without splitting a character", () => {
    const folded = fold(`SUMMARY:${"é".repeat(60)}`);
    for (const line of folded.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(folded.split("\r\n").map((l, i) => (i === 0 ? l : l.slice(1))).join("")).toBe(`SUMMARY:${"é".repeat(60)}`);
  });
});
