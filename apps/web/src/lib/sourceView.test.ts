import { describe, expect, it } from "vitest";
import { markedItems, parseTextTable, readingBlocks, type Passage } from "./sourceView";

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

  it("marks every passage that holds the cited text, after the document was read again", () => {
    const parts = [passage("p0", "Rules for all."), passage("p1", "Topic | Limit\nGuests | 2 a day"), passage("p2", "Parking.")];
    const [text, table, after] = readingBlocks(parts, "p0", "p1");
    expect([text!.segments[0]!.cited, table!.table!.rows[0]!.cited, after!.segments[0]!.cited]).toEqual([true, true, false]);
  });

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

describe("a document opened from its workspace, with nothing cited (ADR-073)", () => {
  it("prints the whole document in order and marks nothing", () => {
    const blocks = readingBlocks([passage("p0", "First paragraph.\n\nEnds with the overlap."), passage("p1", "Ends with the overlap.\n\nSecond paragraph."), passage("p2", "Topic | Limit\nGuests | 2 a day", "Rules")]);
    expect(blocks.map((b) => b.heading)).toEqual(["Refunds", null, "Rules"]);
    expect(blocks.flatMap((b) => [...b.segments.map((s) => s.cited), ...(b.table?.rows.map((r) => r.cited) ?? [])])).not.toContain(true);
    expect(blocks[1]!.segments[0]!.text).toBe("Second paragraph.");
  });

  it("marks nothing on a PDF page when there's no passage to find", () => {
    expect(markedItems(["Refunds are approved by finance."], "").size).toBe(0);
  });
});

describe("tables in documents", () => {
  const head = "| Topic | Limit |\n| --- | --- |";

  it("joins a table's parts under one set of headings, with only the cited part's rows marked", () => {
    const parts = [passage("p0", "Limits are per person."), passage("p1", `${head}\n| Guests | 2 |`), passage("p2", `${head}\n| Passwords | 5 |\n| Codes | 3 |`), passage("p3", "After.")];
    const blocks = readingBlocks(parts, "p2");
    expect(blocks.map((b) => b.id)).toEqual(["p0", "p1", "p3"]);
    expect(blocks[1]!.table).toEqual({
      columns: ["Topic", "Limit"],
      rows: [
        { cells: ["Guests", "2"], cited: false },
        { cells: ["Passwords", "5"], cited: true },
        { cells: ["Codes", "3"], cited: true },
      ],
    });
  });

  it("starts a new table where the headings or the section change", () => {
    const other = "| Name | Desk |\n| --- | --- |\n| Ama | 4 |";
    expect(readingBlocks([passage("p0", `${head}\n| a | 1 |`), passage("p1", other), passage("p2", other, "Staff")], "none").map((b) => b.table!.rows.length)).toEqual([1, 1, 1]);
  });

  it("reads a Word table, empty cells and a written pipe, and nothing that isn't a table", () => {
    expect(parseTextTable("Topic | Limit | Who\nGuests |  | Reception")).toEqual({ columns: ["Topic", "Limit", "Who"], rows: [{ cells: ["Guests", "", "Reception"] }] });
    expect(parseTextTable(`${head}\n| a \\| b | 1 |`)!.rows[0]!.cells).toEqual(["a | b", "1"]);
    for (const text of ["One | line", "First.\n\na | b", "a | b\nno separator here"]) expect(parseTextTable(text)).toBeNull();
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

  it("marks a table's rows one by one, with headings that are repeated from another page", () => {
    const part = "Topic | Limit | Why\nGuests | 2 a day | Fire rules\nPasswords | 5 tries | Safety";
    // The second row's cells are wrapped, and drawn line by line.
    const items = ["Codes", "3", "Fire rules", "Guests", " ", "2 a day", "Fire rules", "Pass", "5", "Safety", "words", "tries", "After the table"];
    expect([...markedItems(items, part)]).toEqual([3, 5, 6, 7, 8, 9, 10, 11]);
    expect(markedItems(["Nothing", "here"], part).size).toBe(0);
  });

  it("marks nothing on a page without the passage", () => {
    expect(markedItems(["Holidays are 25 days a year, taken in agreement with your manager."], cited).size).toBe(0);
    expect(markedItems([], cited).size).toBe(0);
  });
});
