import { describe, expect, it } from "vitest";
import { markedItems, readingBlocks, type Passage } from "./sourceView";

const passage = (id: string, content: string, section: string | null = "Refunds"): Passage => ({
  id,
  position: Number(id.slice(1)),
  section,
  page: null,
  content,
});

describe("readingBlocks", () => {
  const a = passage("p0", "First paragraph.\n\nEnds with the overlap.");
  const b = passage("p1", "Ends with the overlap.\n\nSecond paragraph.");
  const c = passage("p2", "Holidays are 25 days.", "Holidays");

  it("prints each passage's repeated start once, and a heading where the section changes", () => {
    expect(readingBlocks([a, b, c], "none")).toEqual([
      { id: "p0", heading: "Refunds", segments: [{ text: a.content, cited: false }] },
      { id: "p1", heading: null, segments: [{ text: "Second paragraph.", cited: false }] },
      { id: "p2", heading: "Holidays", segments: [{ text: "Holidays are 25 days.", cited: false }] },
    ]);
  });

  it("marks all of the cited passage, its repeated start included, where it is printed", () => {
    const [first, second] = readingBlocks([a, b], "p1");
    expect(first!.segments).toEqual([
      { text: "First paragraph.\n\n", cited: false },
      { text: "Ends with the overlap.", cited: true },
    ]);
    expect(second!.segments).toEqual([{ text: "Second paragraph.", cited: true }]);
  });

  it("doesn't print a section's title twice: once as the heading is enough", () => {
    const titled = passage("p0", "Expenses\n\nHome office costs are paid back.", "Benefits > Expenses");
    const [block] = readingBlocks([titled], "p0");
    expect(block).toEqual({ id: "p0", heading: "Benefits > Expenses", segments: [{ text: "Home office costs are paid back.", cited: true }] });
    // A sentence that merely starts with the same word stays whole.
    const sentence = passage("p0", "Expenses are paid back monthly.", "Expenses");
    expect(readingBlocks([sentence], "none")[0]!.segments[0]!.text).toBe("Expenses are paid back monthly.");
  });

  it("shows a passage that is only its title once, but keeps its words when it's the cited one", () => {
    const title = passage("p0", "Slide 1: 2027 plan", "Slide 1: 2027 plan");
    const segments = (cited: string) => readingBlocks([title], cited)[0]!.segments;
    expect(segments("none")).toEqual([{ text: "", cited: false }]);
    expect(segments("p0")).toEqual([{ text: "Slide 1: 2027 plan", cited: true }]);
  });

  it("keeps text that only looks like an overlap, and never strips across sections", () => {
    const other = passage("p1", "Not the end.\n\nMore.");
    expect(readingBlocks([a, other], "none")[1]!.segments[0]!.text).toBe(other.content);
    const nextSection = passage("p1", "Ends with the overlap.\n\nNew section.", "Holidays");
    expect(readingBlocks([a, nextSection], "none")[1]!.segments[0]!.text).toBe(nextSection.content);
  });
});

describe("markedItems", () => {
  const cited = "Refunds are approved by finance within five days of the request, and paid by transfer.";

  it("marks the pieces holding the passage, whatever the spacing, hyphens and line breaks", () => {
    const items = ["Section 4", "Refunds are ap-", "proved by finance within", "five days of the request, and paid", "by transfer.", "Section 5"];
    expect([...markedItems(items, cited)]).toEqual([1, 2, 3, 4]);
  });

  it("marks the start of the next page when the passage carries on there", () => {
    const items = ["of the request, and paid by", "transfer.", "Holidays are 25 days a year, taken in agreement with your manager."];
    expect([...markedItems(items, cited)]).toEqual([0, 1]);
  });

  it("marks nothing on a page without the passage", () => {
    expect(markedItems(["Holidays are 25 days a year, taken in agreement with your manager."], cited).size).toBe(0);
    expect(markedItems([], cited).size).toBe(0);
  });
});
