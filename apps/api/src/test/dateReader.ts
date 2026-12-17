import type { DateReader } from "../ai/geminiDates.js";

type Raw = {
  title: string;
  passage: number;
  quote: string;
  date?: string;
  weekday?: string;
  repeatsWeekly?: boolean;
  endDate?: string;
  startTime?: string;
  endTime?: string;
  location?: string;
  confidence?: "high" | "medium" | "low";
};

// Stands in for the model that reads dates. `answer` decides what each batch returns;
// `calls` holds the passage numbers each batch was given.
export function createFakeDateReader(answer: (numbers: number[]) => { term?: { start: string; end: string }; events: Raw[] }) {
  const calls: number[][] = [];
  const reader: DateReader & { calls: number[][] } = {
    model: "fake",
    calls,
    async read(passages) {
      const numbers = passages.map((p) => p.number);
      calls.push(numbers);
      const { term = { start: "", end: "" }, events } = answer(numbers);
      return {
        term,
        events: events.map((e) => ({
          date: "",
          weekday: "",
          repeatsWeekly: false,
          endDate: "",
          startTime: "",
          endTime: "",
          location: "",
          confidence: "high",
          ...e,
        })),
      };
    },
  };
  return reader;
}
