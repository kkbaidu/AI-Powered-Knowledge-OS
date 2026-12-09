import { strFromU8, unzipSync } from "fflate";
import { extractText } from "unpdf";
import type { documentFailureReason } from "../db/schema/index.js";
import { cleanText, createOutline, type Block } from "./text.js";

export type FailureReason = (typeof documentFailureReason.enumValues)[number];

// The file itself is the problem, so trying again cannot help.
export class UnprocessableFileError extends Error {
  constructor(readonly reason: FailureReason, options?: ErrorOptions) {
    super(`Cannot process file: ${reason}`, options);
    this.name = "UnprocessableFileError";
  }
}

const MAX_TEXT_LENGTH = 5_000_000; // characters; about 2,500 pages
const MAX_XML_BYTES = 50 * 1024 * 1024;

// Runs inside the extraction process (see runExtraction.ts), because files are hostile.
export async function extractBlocks(mimeType: string, content: Uint8Array): Promise<Block[]> {
  let blocks: Block[];
  try {
    blocks = await parse(mimeType, content);
  } catch (err) {
    if (err instanceof UnprocessableFileError) throw err;
    throw new UnprocessableFileError("unreadable_file", { cause: err });
  }
  if (blocks.length === 0) throw new UnprocessableFileError("no_text");
  if (blocks.reduce((sum, b) => sum + b.text.length, 0) > MAX_TEXT_LENGTH) {
    throw new UnprocessableFileError("too_much_text");
  }
  return blocks;
}

async function parse(mimeType: string, content: Uint8Array): Promise<Block[]> {
  switch (mimeType) {
    case "application/pdf":
      return parsePdf(content);
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return parseDocx(content);
    case "text/markdown":
      return parseMarkdown(strFromU8(content));
    case "text/plain":
      return parsePlainText(strFromU8(content));
    default:
      throw new Error(`No parser for ${mimeType}`);
  }
}

async function parsePdf(content: Uint8Array): Promise<Block[]> {
  const { text: pages } = await extractText(new Uint8Array(content), { mergePages: false });
  return pages
    .map((text, i) => ({ text: cleanText(text).trim(), page: i + 1 }))
    .filter((block) => block.text.length > 0);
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
    outline.paragraph(paragraph);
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

// A .docx is a zip, and the text is in one XML file inside it.
function parseDocx(content: Uint8Array): Block[] {
  let tooBig = false;
  // fflate writes into a buffer of the size the zip declares, so checking that size really
  // does limit memory: a zip bomb that lies about it is cut off, not expanded.
  const files = unzipSync(content, {
    filter: (file) => {
      if (file.name !== "word/document.xml") return false;
      tooBig = file.originalSize > MAX_XML_BYTES;
      return !tooBig;
    },
  });
  if (tooBig) throw new UnprocessableFileError("too_much_text");
  const xml = files["word/document.xml"];
  if (!xml) throw new UnprocessableFileError("unreadable_file"); // some other kind of zip
  return parseWordXml(strFromU8(xml));
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (match, hex, dec, name) => {
    if (name) return ENTITIES[name as string] ?? match;
    const code = hex ? parseInt(hex as string, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

// Reads only the tags that matter: paragraphs, their heading style, and text. There is no
// general XML parser, so there are no external entities to attack.
export function parseWordXml(xml: string): Block[] {
  const outline = createOutline();
  const tags = /<w:pStyle w:val="([^"<]*)"|<w:t(?: [^<>]*)?>([^<]*)<|<w:(tab|br|cr)(?: [^<>]*)?\/>|<\/w:(p|tabs)>/g;
  let text = "";
  let level = 0;

  for (const [, style, run, space, end] of xml.matchAll(tags)) {
    if (style !== undefined) {
      level = style === "Title" ? 1 : Number(/^Heading([1-6])$/.exec(style)?.[1] ?? 0);
    } else if (run !== undefined) {
      text += decodeEntities(run);
    } else if (space) {
      text += space === "tab" ? "\t" : "\n";
    } else if (end === "tabs") {
      text = ""; // those tabs were tab-stop settings, which come before any text
    } else {
      const paragraph = cleanText(text).trim();
      if (level > 0 && paragraph) outline.heading(level, paragraph.replace(/\s+/g, " "));
      else outline.paragraph(paragraph);
      text = "";
      level = 0;
    }
  }
  return outline.finish();
}
