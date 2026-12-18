import { PDFDocument } from "pdf-lib";
import { describe, it, expect } from "vitest";
import { strToU8, zipSync } from "fflate";
import { docx, pdf, SCAN } from "../test/files.js";
import { extractBlocks, extractDocument, MAX_SCANNED_PAGES, parseMarkdown, parsePlainText, parseWordXml, SCAN_BATCH_PAGES } from "./extract.js";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const p = (text: string, style = "") =>
  `<w:p>${style && `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

describe("markdown", () => {
  it("keeps the path of headings for each paragraph", () => {
    expect(parseMarkdown("intro\n\n# Auth\n## OAuth\nUses PKCE.\nAlways.\n\nMore.\n# Data\n\nPostgres.")).toEqual([
      { text: "intro" },
      { text: "OAuth", section: "Auth > OAuth" },
      { text: "Uses PKCE.\nAlways.", section: "Auth > OAuth" },
      { text: "More.", section: "Auth > OAuth" },
      { text: "Data", section: "Data" },
      { text: "Postgres.", section: "Data" },
    ]);
  });

  it("uses a bold lead-in as a subheading of the current section", () => {
    const text = "# ADR\n## Decisions\n**Request IDs.** Run first.\n\n**Health.**\n- live\n- ready\n\n**Status:** done\n## Notes\nq";
    expect(parseMarkdown(text)).toEqual([
      { text: "Request IDs", section: "ADR > Decisions > Request IDs" },
      { text: "Run first.", section: "ADR > Decisions > Request IDs" },
      { text: "Health", section: "ADR > Decisions > Health" },
      { text: "- live\n- ready", section: "ADR > Decisions > Health" },
      { text: "Status", section: "ADR > Decisions > Status" },
      { text: "done", section: "ADR > Decisions > Status" },
      { text: "Notes", section: "ADR > Notes" }, // a real heading ends the lead-in's section
      { text: "q", section: "ADR > Notes" },
    ]);
    expect(parseMarkdown("**Config.** x")).toEqual([
      { text: "Config", section: "Config" },
      { text: "x", section: "Config" },
    ]);
  });

  it("leaves ordinary bold text alone", () => {
    for (const text of [
      "**Important** step first.",
      "Run **this.** now",
      "- **Prisma**: rejected.",
      `**${"A very long bold sentence that keeps going ".repeat(3)}.** x`,
    ]) {
      expect(parseMarkdown(text), text).toEqual([{ text }]);
    }
  });

  it("keeps a heading that has nothing under it", () => {
    expect(parseMarkdown("# A\n# B").map((b) => b.text)).toEqual(["A", "B"]);
  });

  it("does not mistake a comment in a code block for a heading", () => {
    expect(parseMarkdown("```sh\n# install\n\nnpm i\n```\n# Real\nx").map((b) => b.text)).toEqual([
      "```sh\n# install\n\nnpm i\n```",
      "Real",
      "x",
    ]);
  });
});

describe("plain text", () => {
  it("splits on blank lines and removes characters Postgres cannot store", () => {
    expect(parsePlainText("﻿one\r\nstill one\r\n \r\ntwo\u0000!")).toEqual([
      { text: "one\nstill one" },
      { text: "two!" },
    ]);
  });
});

describe("markdown tables", () => {
  it("finds a table, with or without outer pipes, and the line above it", () => {
    const table = { head: "| Topic | Limit |\n|:---|---:|", rows: ["| Passwords | 5 tries |", "| Guests | 2 |"] };
    const text = [table.head, ...table.rows].join("\n");
    expect(parseMarkdown(`# Limits\n${text}\n\nAfter`)).toEqual([
      { text, section: "Limits", table },
      { text: "After", section: "Limits" },
    ]);
    expect(parseMarkdown(`Per person:\n${text}`)).toEqual([{ text: "Per person:" }, { text, table }]);
    expect(parseMarkdown("a | b\n--- | ---\n1 | 2")[0]!.table).toEqual({ head: "a | b\n--- | ---", rows: ["1 | 2"] });
  });

  it("leaves code, rules and headings without rows alone, and is quick on a hostile line", () => {
    for (const text of ["```\na | b\n--- | ---\n1 | 2\n```", "a | b\nc | d", "Title\n-----\ntext", "| a |\n| --- |"]) {
      expect(parseMarkdown(text).every((b) => !b.table)).toBe(true);
    }
    const started = performance.now();
    parseMarkdown(`a | b\n|${"-".repeat(200_000)}x\n${"- ".repeat(100_000)}|x\nc`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("docx", () => {
  it("reads headings, text split across runs, entities, tabs and line breaks", () => {
    const xml =
      p("R&amp;D &#233;&#xE9; &unknown;", "Heading1") +
      '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="1"/></w:tabs></w:pPr>' +
      "<w:r><w:t>Hel</w:t></w:r><w:r><w:t>lo</w:t><w:tab/><w:t>you</w:t><w:br/><w:t>there</w:t></w:r></w:p>" +
      "<w:p/><w:p><w:r><w:delText>deleted</w:delText></w:r></w:p>";
    expect(parseWordXml(xml)).toEqual([
      { text: "R&D éé &unknown;", section: "R&D éé &unknown;" },
      { text: "Hello\tyou\nthere", section: "R&D éé &unknown;" },
    ]);
  });

  describe("tables", () => {
    const cell = (text: string, props = "") => `<w:tc><w:tcPr>${props}</w:tcPr>${p(text)}</w:tc>`;
    const row = (...cells: string[]) => `<w:tr>${cells.map((c) => (c.startsWith("<") ? c : cell(c))).join("")}</w:tr>`;
    const table = (...rows: string[]) => `<w:tbl><w:tblPr/><w:tblGrid/>${rows.join("")}</w:tbl>`;
    const texts = (xml: string) => parseWordXml(xml).map((b) => b.text);

    it("keeps each row together, and an empty cell in its place", () => {
      const xml = p("Limits", "Heading1") + table(row("Topic", "Limit", "Who"), row("Passwords", "5 tries", "IT"), row("Guests", "", "Reception")) + p("After");
      expect(parseWordXml(xml)).toEqual([
        {
          text: "Topic | Limit | Who\nPasswords | 5 tries | IT\nGuests |  | Reception",
          section: "Limits",
          table: { head: "Topic | Limit | Who", rows: ["Passwords | 5 tries | IT", "Guests |  | Reception"] },
        },
        { text: "After", section: "Limits" },
      ]);
    });

    it("puts merged cells under the right headings", () => {
      const xml = table(
        row("City", "Month", "Sales"),
        row(cell("Accra", '<w:vMerge w:val="restart"/>'), "Jan", "1"),
        row(cell("", "<w:vMerge/>"), "Feb", "2"),
        row(cell("All cities", '<w:gridSpan w:val="2"/>'), "3"),
      );
      expect(texts(xml)).toEqual(["City | Month | Sales\nAccra | Jan | 1\nAccra | Feb | 2\nAll cities |  | 3"]);
    });

    it("joins a cell's paragraphs, and a table inside it, into that cell", () => {
      const inner = table(row("a", "b"), row("c", "d"));
      const xml = table(row("Item", "Note"), row("Tea", `<w:tc>${p("Hot")}${p("or | iced")}${inner}</w:tc>`), row("Milk", "Cold"));
      expect(texts(xml)).toEqual(["Item | Note\nTea | Hot or / iced a b c d\nMilk | Cold"]);
    });

    it("reads a table used for layout as the paragraphs it holds", () => {
      expect(texts(table(row("One box"), row("Another")))).toEqual(["One box", "Another"]);
      const xml = table(row(`<w:tc>${p("Contact", "Heading2")}${p("Call us")}</w:tc>`, "Right side"), row("x", "y"));
      expect(parseWordXml(xml)[1]).toEqual({ text: "Call us", section: "Contact" });
    });
  });

  it("reads a real archive", async () => {
    expect(await extractBlocks(DOCX, docx(p("Hello")))).toEqual([{ text: "Hello" }]);
  });

  it("refuses a zip bomb, and one that lies about its size stays small", async () => {
    const bomb = zipSync({ "word/document.xml": new Uint8Array(60 * 1024 * 1024) });
    await expect(extractBlocks(DOCX, bomb)).rejects.toMatchObject({ reason: "too_much_text" });

    // Claim 100 bytes in the central directory, where the size is read from.
    const directory = Buffer.from(bomb.buffer, bomb.byteOffset, bomb.length).lastIndexOf("PK\x01\x02");
    new DataView(bomb.buffer, bomb.byteOffset).setUint32(directory + 24, 100, true);
    await expect(extractBlocks(DOCX, bomb)).rejects.toMatchObject({ reason: "no_text" });
  });

  it("refuses some other zip, and a broken one", async () => {
    await expect(extractBlocks(DOCX, zipSync({ "a.txt": strToU8("a") }))).rejects.toMatchObject({
      reason: "unreadable_file",
    });
    await expect(extractBlocks(DOCX, Buffer.from("PK\x03\x04"))).rejects.toMatchObject({ reason: "unreadable_file" });
  });
});

describe("pdf", () => {
  it("reads each page and remembers its number", async () => {
    expect(await extractBlocks("application/pdf", pdf("First", "", "Third"))).toEqual([
      { text: "First", page: 1 },
      { text: "Third", page: 3 },
    ]);
  });

  it("sets scanned pages aside, as a small PDF of just those pages, to be read from their images", async () => {
    const { blocks, scanned } = await extractDocument("application/pdf", pdf("First page of real text here", SCAN, "", SCAN));
    expect(blocks).toEqual([{ text: "First page of real text here", page: 1 }]);
    expect(scanned.map((s) => s.pages)).toEqual([[2, 4]]); // the blank page 3 has no image: left alone
    expect((await PDFDocument.load(scanned[0]!.pdf)).getPageCount()).toBe(2);
  });

  it("splits a long scan into batches, and refuses one too long to read", async () => {
    const { scanned } = await extractDocument("application/pdf", pdf(...Array<string>(MAX_SCANNED_PAGES).fill(SCAN)));
    expect(scanned.map((s) => s.pages.length)).toEqual(Array<number>(MAX_SCANNED_PAGES / SCAN_BATCH_PAGES).fill(SCAN_BATCH_PAGES));
    await expect(extractDocument("application/pdf", pdf(...Array<string>(MAX_SCANNED_PAGES + 1).fill(SCAN)))).rejects.toMatchObject({
      reason: "too_many_scanned_pages",
    });
  });

  it("says why a blank or a corrupt file cannot be used", async () => {
    await expect(extractBlocks("application/pdf", pdf(""))).rejects.toMatchObject({ reason: "no_text" });
    await expect(extractBlocks("application/pdf", Buffer.from("%PDF-1.4 junk"))).rejects.toMatchObject({
      reason: "unreadable_file",
    });
  });
});

it("refuses more text than we are willing to index", async () => {
  await expect(extractBlocks("text/plain", Buffer.alloc(5_000_001, "a"))).rejects.toMatchObject({
    reason: "too_much_text",
  });
});
