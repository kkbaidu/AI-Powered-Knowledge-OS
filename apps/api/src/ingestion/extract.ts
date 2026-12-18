import { strFromU8 } from "fflate";
import { PDFDocument } from "pdf-lib";
import { getDocumentProxy, inspectPages } from "unpdf";
import { MAX_TEXT_LENGTH, UnprocessableFileError } from "./failure.js";
import { decodeEntities, readParts } from "./ooxml.js";
import { parseCsv } from "./csv.js";
import { readPage, type Carried } from "./pdfTables.js";
import { parsePptx } from "./pptx.js";
import { parseXlsx } from "./xlsx.js";
import { cleanText, createOutline, tableLine, type Block, type TextTable } from "./text.js";

export { UnprocessableFileError, type FailureReason } from "./failure.js";

// PDF pages that hold no text of their own, like a scan: the worker has them read from the
// page image (readScans.ts). `pdf` holds exactly those pages, in the order of `pages`.
export interface ScannedPages {
  pages: number[];
  pdf: Uint8Array;
}
export interface Extraction {
  blocks: Block[];
  scanned: ScannedPages[];
}

// A page is a scan when it is mostly image and has almost no text. A scanned page often
// carries a stamped page number or a little noise; a real page of text has far more. A
// blank page, or a short one without an image, is just that, and isn't sent to be read.
const MIN_PAGE_TEXT = 20;
const MIN_IMAGE_COVERAGE = 0.5;
// Scanned pages are read 10 at a time, so each request to the model stays small, and at
// most 100 a document, which bounds what one upload can cost.
export const SCAN_BATCH_PAGES = 10;
export const MAX_SCANNED_PAGES = 100;

// Runs inside the extraction process (see runExtraction.ts), because files are hostile.
export async function extractDocument(mimeType: string, content: Uint8Array): Promise<Extraction> {
  let extraction: Extraction;
  try {
    extraction = mimeType === "application/pdf" ? await parsePdf(content) : { blocks: await parse(mimeType, content), scanned: [] };
  } catch (err) {
    if (err instanceof UnprocessableFileError) throw err;
    throw new UnprocessableFileError("unreadable_file", { cause: err });
  }
  if (extraction.blocks.length === 0 && extraction.scanned.length === 0) throw new UnprocessableFileError("no_text");
  if (extraction.blocks.reduce((sum, b) => sum + b.text.length, 0) > MAX_TEXT_LENGTH) {
    throw new UnprocessableFileError("too_much_text");
  }
  return extraction;
}

// The text, for files with no scanned pages: what most tests want.
export async function extractBlocks(mimeType: string, content: Uint8Array): Promise<Block[]> {
  const { blocks, scanned } = await extractDocument(mimeType, content);
  if (blocks.length === 0 && scanned.length > 0) throw new UnprocessableFileError("no_text");
  return blocks;
}

async function parse(mimeType: string, content: Uint8Array): Promise<Block[]> {
  switch (mimeType) {
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return parseDocx(content);
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return parsePptx(content);
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return parseXlsx(content);
    case "text/csv":
      return parseCsv(content);
    case "text/markdown":
      return parseMarkdown(strFromU8(content));
    case "text/plain":
      return parsePlainText(strFromU8(content));
    default:
      throw new Error(`No parser for ${mimeType}`);
  }
}

async function parsePdf(content: Uint8Array): Promise<Extraction> {
  const doc = await getDocumentProxy(new Uint8Array(content));
  const { pages: inspected } = await inspectPages(doc);
  const scans = inspected
    .map((p, i) => ({ ...p, page: i + 1 }))
    .filter((p) => p.textLength < MIN_PAGE_TEXT && p.imageCoverage >= MIN_IMAGE_COVERAGE)
    .map((p) => p.page);
  if (scans.length > MAX_SCANNED_PAGES) throw new UnprocessableFileError("too_many_scanned_pages");
  const blocks: Block[] = [];
  let before: Carried | null = null;
  for (let page = 1; page <= doc.numPages; page++) {
    const read: { blocks: Block[]; carried: Carried | null } = scans.includes(page) ? { blocks: [], carried: null } : await readPage(await doc.getPage(page), page, before);
    blocks.push(...read.blocks);
    before = read.carried;
  }
  return {
    blocks,
    scanned: scans.length > 0 ? await splitPages(content, scans) : [],
  };
}

// Copies the given pages (1-based) into small PDFs of their own, a batch at a time.
async function splitPages(content: Uint8Array, pages: number[]): Promise<ScannedPages[]> {
  const source = await PDFDocument.load(content, { updateMetadata: false });
  const batches: ScannedPages[] = [];
  for (let i = 0; i < pages.length; i += SCAN_BATCH_PAGES) {
    const batch = pages.slice(i, i + SCAN_BATCH_PAGES);
    const out = await PDFDocument.create();
    for (const page of await out.copyPages(source, batch.map((p) => p - 1))) out.addPage(page);
    batches.push({ pages: batch, pdf: await out.save() });
  }
  return batches;
}

export function parsePlainText(text: string): Block[] {
  const outline = createOutline();
  for (const paragraph of cleanText(text).split(/\n[ \t]*\n/)) outline.paragraph(paragraph);
  return outline.finish();
}

// A paragraph that opens with a short bold phrase ("**Health.** The probe...") is used as a
// subheading: many documents mark their sections that way instead of with headings, and
// without it a whole "Decisions" section about five subjects becomes one blurred chunk.
// Short only, so ordinary emphasis at the start of a paragraph is left alone.
// It must end in "." or ":" or stand on its own line: "**Health.** ...", "**Status:** ...".
const LEAD_IN = /^\*\*([^*\n]{1,80}?)(?:[.:]\*\*|\*\*[.:]|\*\*(?=[ \t]*(?:\n|$)))[ \t]*\n?/;

// The line of dashes under a table's headings: "| --- | :---: |".
// Checked cell by cell: one pattern for the whole line could take for ever on a hostile one.
const isTableRule = (line: string) =>
  line.includes("|") && line.trim().replace(/^\||\|$/g, "").split("|").every((cell) => /^:?-+:?$/.test(cell.trim()));

export function parseMarkdown(text: string): Block[] {
  const outline = createOutline();
  let lines: string[] = [];
  let level = 0; // of the last real heading; a lead-in sits one below it
  let fence = ""; // inside a code block, "# x" is a comment and blank lines mean nothing
  const endParagraph = () => {
    let paragraph = lines.join("\n");
    const leadIn = LEAD_IN.exec(paragraph);
    if (leadIn) {
      outline.heading(level + 1, leadIn[1]!.trim());
      paragraph = paragraph.slice(leadIn[0].length);
    }
    const own = paragraph.split("\n");
    const rule = /^ {0,3}(```|~~~)/m.test(paragraph) ? -1 : own.findIndex((l, i) => i > 0 && own[i - 1]!.includes("|") && isTableRule(l));
    if (rule > 0 && rule < own.length - 1) {
      outline.paragraph(own.slice(0, rule - 1).join("\n")); // a line of text right above it
      outline.table({ head: own.slice(rule - 1, rule + 1).join("\n"), rows: own.slice(rule + 1) });
    } else outline.paragraph(paragraph);
    lines = [];
  };

  for (const line of cleanText(text).split("\n")) {
    const marker = /^ {0,3}(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || marker === fence)) fence = fence ? "" : marker;
    const heading = fence ? null : /^(#{1,6})[ \t]+(\S.*)$/.exec(line);
    if (heading) {
      endParagraph();
      level = heading[1]!.length;
      outline.heading(level, heading[2]!.trim());
    } else if (!fence && line.trim() === "") {
      endParagraph();
    } else {
      lines.push(line);
    }
  }
  endParagraph();
  return outline.finish();
}

function parseDocx(content: Uint8Array): Block[] {
  const xml = readParts(content, (name) => name === "word/document.xml").get("word/document.xml");
  if (!xml) throw new UnprocessableFileError("unreadable_file"); // some other kind of zip
  return parseWordXml(xml);
}

interface WordTable {
  paragraphs: { text: string; level: number }[]; // as they came, in case it isn't data
  rows: string[][];
  row: string[];
  cell: string[]; // the paragraphs of the cell being read
  span: number; // columns it covers
  continued: boolean; // the cell above, merged down into this row
}

// Reads only the tags that matter: paragraphs, their heading style, text, and tables.
export function parseWordXml(xml: string): Block[] {
  const outline = createOutline();
  const tags =
    /<w:pStyle w:val="([^"<]*)"|<w:t(?: [^<>]*)?>([^<]*)<|<w:(tab|br|cr)(?: [^<>]*)?\/>|<(\/?)w:tbl>|<w:gridSpan w:val="(\d{1,3})"|<w:vMerge((?: [^<>]*)?)\/>|<\/w:(p|tabs|tc|tr)>/g;
  let text = "";
  let level = 0;
  let table: WordTable | null = null;
  let depth = 0; // a table inside a cell is read as that cell's text
  const add = (paragraph: string, at: number) => {
    if (at > 0 && paragraph) outline.heading(at, paragraph.replace(/\s+/g, " "));
    else outline.paragraph(paragraph);
  };

  for (const [, style, run, space, closing, span, merge, end] of xml.matchAll(tags)) {
    if (style !== undefined) {
      level = style === "Title" ? 1 : Number(/^Heading([1-6])$/.exec(style)?.[1] ?? 0);
    } else if (run !== undefined) {
      text += decodeEntities(run);
    } else if (space) {
      text += space === "tab" ? "\t" : "\n";
    } else if (closing !== undefined) {
      depth += closing ? -1 : 1;
      if (!closing && depth === 1) table = { paragraphs: [], rows: [], row: [], cell: [], span: 1, continued: false };
      if (closing && depth === 0 && table) {
        if (isDataTable(table)) outline.table(wordTable(table.rows));
        else for (const p of table.paragraphs) add(p.text, p.level);
        table = null;
      }
    } else if (span !== undefined) {
      if (table && depth === 1) table.span = Number(span);
    } else if (merge !== undefined) {
      if (table && depth === 1) table.continued = !merge.includes("restart");
    } else if (end === "tabs") {
      text = ""; // those tabs were tab-stop settings, which come before any text
    } else if (end === "tc") {
      if (table && depth === 1) {
        const own = table.cell.join(" ").replace(/\s+/g, " ").trim().replace(/(^| )\|(?= |$)/g, "$1/");
        table.row.push(table.continued ? (table.rows.at(-1)?.[table.row.length] ?? "") : own, ...Array<string>(Math.max(0, table.span - 1)).fill(""));
        table.cell = [];
        table.span = 1;
        table.continued = false;
      }
    } else if (end === "tr") {
      if (table && depth === 1) {
        if (table.row.some(Boolean)) table.rows.push(table.row);
        table.row = [];
      }
    } else {
      const paragraph = cleanText(text).trim();
      if (table) {
        table.paragraphs.push({ text: paragraph, level });
        table.cell.push(paragraph);
      } else add(paragraph, level);
      text = "";
      level = 0;
    }
  }
  return outline.finish();
}

// Word tables are also used to lay out a page: one column, or headings inside the cells.
// Those read better as the paragraphs they hold.
const isDataTable = ({ rows, paragraphs }: WordTable) =>
  rows.length > 1 && rows.some((r) => r.filter(Boolean).length > 1) && !paragraphs.some((p) => p.level > 0 && p.text);

const wordTable = (rows: string[][]): TextTable => {
  const [head, ...rest] = rows.map(tableLine);
  return { head: head!, rows: rest };
};
