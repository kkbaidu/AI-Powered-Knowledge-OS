import { posix } from "node:path";
import { MAX_TEXT_LENGTH, UnprocessableFileError } from "./failure.js";
import { decodeEntities, readParts } from "./ooxml.js";
import { cleanText, type Block } from "./text.js";

// PowerPoint files, and Google Slides exported as one (ADR-060). Each slide is a section
// named "Slide 3: Pricing", so a citation says which slide, and no chunk mixes two slides.
// Speaker notes are a section under their slide: an answer taken from them says so.
const PRESENTATION = "ppt/presentation.xml";
const PARTS = /^ppt\/(?:_rels\/presentation\.xml\.rels|presentation\.xml|slides\/[^/]+\.xml|slides\/_rels\/[^/]+\.rels|notesSlides\/[^/]+\.xml)$/;
const MAX_TITLE = 120;

export function parsePptx(content: Uint8Array): Block[] {
  const parts = readParts(content, (name) => PARTS.test(name));
  const presentation = parts.get(PRESENTATION);
  if (!presentation) throw new UnprocessableFileError("unreadable_file"); // some other kind of zip

  const blocks: Block[] = [];
  let length = 0;
  const add = (text: string, section: string) => {
    // Checked as it grows: many slides can point at the same large notes.
    length += text.length;
    if (length > MAX_TEXT_LENGTH) throw new UnprocessableFileError("too_much_text");
    blocks.push({ text, section });
  };

  slidePaths(presentation, relationships(parts, PRESENTATION)).forEach((path, i) => {
    const xml = path && parts.get(path);
    // Hidden slides are left out, but still counted, as PowerPoint numbers them: they were
    // taken out of the talk, often because they're out of date.
    if (!xml || /<p:sld\s[^<>]*\bshow="(?:0|false)"/.test(xml)) return;
    const { title, texts } = readSlide(xml);
    const notesPath = [...relationships(parts, path).values()].find((p) => p.startsWith("ppt/notesSlides/"));
    const notes = notesPath ? readNotes(parts.get(notesPath) ?? "") : "";
    if (!title && texts.length === 0 && !notes) return; // only pictures, or nothing

    // The heading is text too, so a slide can be found by its title, even with nothing under
    // it but notes, as title slides often are.
    const slide = title ? `Slide ${i + 1}: ${title}` : `Slide ${i + 1}`;
    if (title || texts.length > 0) [slide, ...texts].forEach((text) => add(text, slide));
    if (notes) ["Speaker notes", notes].forEach((text) => add(text, `${slide} > Speaker notes`));
  });
  return blocks;
}

// The slides in the order they are shown, which is not the order of their file names. Null
// for one whose file is missing, so the slides after it keep their numbers.
function slidePaths(presentation: string, targets: Map<string, string>): (string | null)[] {
  const seen = new Set<string>();
  return [...presentation.matchAll(/<p:sldId\s([^<>]*)>/g)].map(([, attributes]) => {
    const path = targets.get(attribute(attributes!, "r:id") ?? "");
    // Each slide once, however often a hostile file lists it.
    if (!path || seen.has(path)) return null;
    seen.add(path);
    return path;
  });
}

// A part's links to others: relationship id to the part's full name in the zip.
function relationships(parts: Map<string, string>, part: string): Map<string, string> {
  const folder = posix.dirname(part);
  const xml = parts.get(`${folder}/_rels/${posix.basename(part)}.rels`) ?? "";
  const links = new Map<string, string>();
  for (const [, attributes] of xml.matchAll(/<Relationship\s([^<>]*)>/g)) {
    const id = attribute(attributes!, "Id");
    const target = attribute(attributes!, "Target");
    if (id && target) links.set(id, target.startsWith("/") ? target.slice(1) : posix.join(folder, target));
  }
  return links;
}

const attribute = (attributes: string, name: string) =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1];

interface Shape {
  placeholder: string | null; // "title", "body", "sldNum"...; null for a free text box
  text: string;
}

// The date, the footer and the slide number repeat on every slide and say nothing about it.
const FURNITURE = new Set(["dt", "ftr", "hdr", "sldNum", "sldImg"]);

function readSlide(xml: string): { title: string; texts: string[] } {
  const shapes = readShapes(xml).filter((s) => !FURNITURE.has(s.placeholder ?? ""));
  const isTitle = (s: Shape) => s.placeholder === "title" || s.placeholder === "ctrTitle";
  // " > " separates sections, so a title may not hold one.
  const title = (shapes.find(isTitle)?.text ?? "").replace(/\s+/g, " ").replace(/ > /g, " › ");
  return {
    title: title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE).trimEnd()}…` : title,
    // A title too long for a heading is kept in full as text.
    texts: shapes.filter((s) => !isTitle(s) || title.length > MAX_TITLE).map((s) => s.text),
  };
}

// The notes page also holds a picture of the slide and a page number: only the body is notes.
const readNotes = (xml: string) =>
  readShapes(xml)
    .filter((s) => s.placeholder === "body")
    .map((s) => s.text)
    .join("\n");

// The text of each shape and table, in the file's order. A shape's paragraphs stay together,
// one to a line, so a list isn't split from the line that introduces it. A table is a line
// per row, its cells separated by " | ".
function readShapes(xml: string): Shape[] {
  // The same content again, for old versions of Office.
  const current = xml.replace(/<mc:Fallback>[^]*?<\/mc:Fallback>/g, "");
  const tags =
    /<(\/?)(p:sp|a:tbl)(?:\s[^<>]*)?>|<p:ph(?=[\s/>])([^<>]*)>|<a:t(?:\s[^<>]*)?>([^<]*)<|<(a:br)(?=[\s/>])|<\/(a:p|a:tc|a:tr)>/g;
  const shapes: Shape[] = [];
  let shape: Shape | null = null;
  let inTable = false;
  for (const [, closing, container, placeholder, run, lineBreak, end] of current.matchAll(tags)) {
    if (container && !closing) {
      shape = { placeholder: null, text: "" };
      inTable = container === "a:tbl";
    } else if (!shape) {
      continue;
    } else if (container) {
      const text = cleanText(shape.text).replace(/[ \t]+$/gm, "").replace(/\n{2,}/g, "\n").trim();
      if (text) shapes.push({ ...shape, text });
      shape = null;
      inTable = false;
    } else if (placeholder !== undefined) {
      shape.placeholder = attribute(placeholder, "type") ?? "body"; // the default is a body
    } else if (run !== undefined) {
      shape.text += decodeEntities(run);
    } else if (lineBreak) {
      shape.text += inTable ? " " : "\n";
    } else if (end === "a:p") {
      shape.text += inTable ? " " : "\n";
    } else if (end === "a:tc") {
      shape.text = `${shape.text.trimEnd()} | `;
    } else {
      shape.text = `${shape.text.replace(/[ |]+$/, "")}\n`;
    }
  }
  return shapes;
}
