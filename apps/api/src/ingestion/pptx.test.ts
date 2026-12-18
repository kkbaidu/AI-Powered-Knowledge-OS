import { strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { pptx, shape } from "../test/files.js";
import { chunkBlocks } from "./chunk.js";
import { extractBlocks } from "./extract.js";

const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const read = (file: Uint8Array) => extractBlocks(PPTX, file);
// The same deck with one part replaced.
const withPart = (file: Buffer, name: string, change: (xml: string) => string) => {
  const parts = unzipSync(file);
  parts[name] = strToU8(change(Buffer.from(parts[name]!).toString()));
  return zipSync(parts);
};

describe("pptx", () => {
  it("reads slides in the order they're shown, each as its own section", async () => {
    expect(await read(pptx({ title: "Pricing", body: shape("Two plans:\nStarter\nTeam &amp; up") }, { title: "Pricing", body: shape("Annual discount") }))).toEqual([
      { text: "Slide 1: Pricing", section: "Slide 1: Pricing" },
      { text: "Two plans:\nStarter\nTeam & up", section: "Slide 1: Pricing" },
      { text: "Slide 2: Pricing", section: "Slide 2: Pricing" },
      { text: "Annual discount", section: "Slide 2: Pricing" },
    ]);
  });

  it("never puts two slides in one passage, even untitled ones", async () => {
    const chunks = chunkBlocks(await read(pptx({ body: shape("One") }, { body: shape("Two") })));
    expect(chunks.map((c) => [c.section, c.content])).toEqual([
      ["Slide 1", "Slide 1\n\nOne"],
      ["Slide 2", "Slide 2\n\nTwo"],
    ]);
  });

  it("keeps speaker notes apart from what the slide shows", async () => {
    expect(await read(pptx({ title: "Roadmap", body: shape("Q1: search"), notes: "Don't promise a date." }, { notes: "Only notes" }))).toEqual([
      { text: "Slide 1: Roadmap", section: "Slide 1: Roadmap" },
      { text: "Q1: search", section: "Slide 1: Roadmap" },
      { text: "Speaker notes", section: "Slide 1: Roadmap > Speaker notes" },
      { text: "Don't promise a date.", section: "Slide 1: Roadmap > Speaker notes" },
      { text: "Speaker notes", section: "Slide 2 > Speaker notes" },
      { text: "Only notes", section: "Slide 2 > Speaker notes" },
    ]);
  });

  it("keeps the title of a slide that has only notes under it", async () => {
    const blocks = await read(pptx({ title: "2027 plan", notes: "Welcome the board." }));
    expect(blocks.map((b) => b.text)).toEqual(["Slide 1: 2027 plan", "Speaker notes", "Welcome the board."]);
  });

  it("leaves out hidden and empty slides, without renumbering the rest", async () => {
    const blocks = await read(pptx({ title: "One" }, { title: "Old prices", hidden: true }, {}, { title: "Four" }));
    expect(blocks.map((b) => b.text)).toEqual(["Slide 1: One", "Slide 4: Four"]);
  });

  it("reads a table row by row, and skips footers and Office's fallback copies", async () => {
    const cell = (t: string) => `<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
    const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tblPr/><a:tblGrid/><a:tr h="1">${cell("Plan")}${cell("Price")}</a:tr><a:tr h="1">${cell("Team")}${cell("$20")}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const copies = `<mc:AlternateContent><mc:Choice Requires="x">${shape("Once")}</mc:Choice><mc:Fallback>${shape("Once")}</mc:Fallback></mc:AlternateContent>`;
    const blocks = await read(pptx({ title: "Plans", body: table + copies + shape("Confidential", "ftr") }));
    expect(blocks.map((b) => b.text)).toEqual(["Slide 1: Plans", "Plan | Price\nTeam | $20", "Once"]);
  });

  it("joins a title split over lines, and keeps one too long for a heading as text", async () => {
    const long = "word ".repeat(40).trim();
    const blocks = await read(pptx({ title: "Costs\n2026 &gt; 2027" }, { title: long }));
    expect(blocks[0]).toEqual({ text: "Slide 1: Costs 2026 › 2027", section: "Slide 1: Costs 2026 › 2027" });
    expect(blocks[1]!.text.length).toBeLessThan(140);
    expect(blocks[2]!.text).toBe(long);
  });

  it("refuses other zips, decks with no text, and ones built to grow", async () => {
    await expect(read(zipSync({ "word/document.xml": strToU8("<w:p/>") }))).rejects.toMatchObject({ reason: "unreadable_file" });
    await expect(read(Buffer.from("PK\x03\x04"))).rejects.toMatchObject({ reason: "unreadable_file" });
    await expect(read(pptx({}, {}))).rejects.toMatchObject({ reason: "no_text" });

    // Two parts, each under the limit, that pass it together.
    const half = new Uint8Array(30 * 1024 * 1024);
    const bomb = zipSync({ "ppt/presentation.xml": strToU8("<p/>"), "ppt/slides/slide1.xml": half, "ppt/slides/slide2.xml": half });
    await expect(read(bomb)).rejects.toMatchObject({ reason: "too_much_text" });

    // One slide listed many times is read once.
    const repeated = withPart(pptx({ title: "Once" }), "ppt/presentation.xml", (xml) => xml.replace(/<p:sldId .*?\/>/, (m) => m.repeat(1000)));
    expect(await read(repeated)).toHaveLength(1);
  });
});
