import { describe, expect, it } from "vitest";
import { createFakeDateReader } from "../test/dateReader.js";
import { BATCH_CHARS, batchPassages, clockTime, comparable, isoDate, MAX_BATCHES, readDates, TooLongError } from "./readDates.js";

const context = { documentName: "Timetable.pdf", today: "2027-01-04", timeZone: "Africa/Accra" };
const TIMETABLE = "Semester 2: 11 January to 30 April 2027\nMonday 09:00–11:00 Organic Chemistry, Room B12\nWednesday 14:00 Lab";
const DEADLINES = "Coursework due 26 February 2027.\nFinal exams run 3–14 May 2027.";
const passages = [
  { chunkId: "c1", text: TIMETABLE },
  { chunkId: "c2", text: DEADLINES },
];

describe("readDates", () => {
  it("keeps events whose quote is in the passage they name, with the term", async () => {
    const reader = createFakeDateReader(() => ({
      term: { start: "2027-01-11", end: "2027-04-30" },
      events: [
        {
          title: "Organic Chemistry",
          weekday: "MON",
          startTime: "09:00",
          endTime: "11:00",
          location: "Room B12",
          passage: 1,
          quote: "Monday 09:00-11:00 Organic Chemistry, Room B12", // a plain hyphen for the en dash
        },
        { title: "Coursework due", date: "2027-02-26", passage: 2, quote: "Coursework due 26 February 2027." },
        { title: "Final exams", date: "2027-05-03", endDate: "2027-05-14", passage: 2, quote: "Final exams run 3–14 May 2027", confidence: "medium" },
      ],
    }));
    const reading = await readDates(reader, passages, context);

    expect(reading.term).toEqual({ start: "2027-01-11", end: "2027-04-30" });
    expect(reading.dropped).toBe(0);
    expect(reading.events).toEqual([
      expect.objectContaining({ title: "Organic Chemistry", date: null, weekday: 1, repeatsWeekly: true, startTime: "09:00", endTime: "11:00", location: "Room B12", chunkId: "c1" }),
      expect.objectContaining({ title: "Coursework due", date: "2027-02-26", weekday: null, repeatsWeekly: false, startTime: null, chunkId: "c2" }),
      expect.objectContaining({ title: "Final exams", date: "2027-05-03", endDate: "2027-05-14", confidence: "medium" }),
    ]);
  });

  it("leaves out an event it can't point to, or that has no day", async () => {
    const reader = createFakeDateReader(() => ({
      events: [
        { title: "Invented seminar", date: "2027-03-01", passage: 1, quote: "Guest seminar on 1 March" }, // not in the passage
        { title: "Lab", weekday: "WED", passage: 2, quote: "Wednesday 14:00 Lab" }, // in passage 1, not 2
        { title: "Lab", weekday: "WED", passage: 7, quote: "Wednesday 14:00 Lab" }, // no such passage
        { title: "Lab", passage: 1, quote: "Wednesday 14:00 Lab" }, // neither a date nor a weekday
        { title: "Lab", date: "2027-02-30", passage: 1, quote: "Wednesday 14:00 Lab" }, // not a real date
        { title: "Lab", weekday: "WED", startTime: "14:00", passage: 1, quote: "wednesday 14:00   LAB" },
      ],
    }));
    const reading = await readDates(reader, passages, context);
    expect(reading.dropped).toBe(5);
    expect(reading.events).toEqual([expect.objectContaining({ title: "Lab", weekday: 3, startTime: "14:00" })]);
  });

  it("drops times and end dates that don't make sense, and counts a repeat once", async () => {
    const reader = createFakeDateReader(() => ({
      events: [
        { title: "Lab", weekday: "WED", startTime: "14:00", endTime: "13:00", passage: 1, quote: "Wednesday 14:00 Lab" },
        { title: "lab", weekday: "WED", startTime: "14:00", passage: 1, quote: "Wednesday 14:00 Lab" },
        { title: "Exams", date: "2027-05-14", endDate: "2027-05-03", startTime: "25:00", passage: 2, quote: "Final exams run" },
      ],
    }));
    const { events } = await readDates(reader, passages, context);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ startTime: "14:00", endTime: null });
    expect(events[1]).toMatchObject({ endDate: null, startTime: null });
  });

  it("reads a long document in batches, numbering passages across all of them", async () => {
    const long = Array.from({ length: 5 }, (_, i) => ({ chunkId: `c${i}`, text: `${"x".repeat(BATCH_CHARS / 2)} part ${i}` }));
    const reader = createFakeDateReader((numbers) => ({
      events: [{ title: `Part ${numbers[0]}`, date: "2027-03-01", passage: numbers[0]!, quote: `part ${numbers[0]! - 1}` }],
    }));
    const { events } = await readDates(reader, long, context);
    expect(reader.calls).toEqual([[1], [2], [3], [4], [5]]);
    expect(events.map((e) => e.chunkId)).toEqual(["c0", "c1", "c2", "c3", "c4"]);

    const tooLong = Array.from({ length: MAX_BATCHES + 1 }, (_, i) => ({ chunkId: `c${i}`, text: "x".repeat(BATCH_CHARS) }));
    expect(() => batchPassages(tooLong)).toThrow(TooLongError);
  });

  it("refuses an answer in the wrong shape, so the job is tried again", async () => {
    const reader = { model: "fake", read: async () => ({ events: "none" }) };
    await expect(readDates(reader, passages, context)).rejects.toMatchObject({ reason: "bad_response" });
  });
});

describe("helpers", () => {
  it("accept only real dates and times", () => {
    expect(isoDate(" 2028-02-29 ")).toBe("2028-02-29");
    expect(isoDate("2027-02-29")).toBeNull();
    expect(isoDate("29/02/2028")).toBeNull();
    expect(clockTime("9:05")).toBe("09:05");
    expect(clockTime("24:00")).toBeNull();
    expect(clockTime("9am")).toBeNull();
  });

  it("compare quotes without caring about curly quotes, dashes or line breaks", () => {
    expect(comparable("“Room\n  B12” – Monday")).toBe(comparable('"room b12" - monday'));
  });
});
