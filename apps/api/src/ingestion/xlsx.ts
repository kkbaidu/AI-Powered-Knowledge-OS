import { UnprocessableFileError } from "./failure.js";
import { numberFormat, type NumberFormat } from "./numberFormat.js";
import { attribute, decodeEntities, readParts, relationships } from "./ooxml.js";
import { tableBlocks, type Cell, type Row } from "./table.js";
import type { Block } from "./text.js";

// Excel files, and Google Sheets exported as one (ADR-061). Hidden sheets are left out;
// hidden rows and columns are read, since a filter or a folded group hides them too.
const WORKBOOK = "xl/workbook.xml";
const PARTS = /^xl\/(?:workbook|sharedStrings|styles|worksheets\/[^/]+)\.xml$|^xl\/_rels\/workbook\.xml\.rels$/;
const MAX_CELLS = 1_000_000; // bounds memory: a cell takes far more here than in the file
const MAX_MERGED_ROWS = 100_000;

export function parseXlsx(content: Uint8Array): Block[] {
  const parts = readParts(content, (name) => PARTS.test(name));
  // Some programs write every tag with a prefix: <x:row> for <row>.
  for (const [name, xml] of parts) if (xml.includes("<x:")) parts.set(name, xml.replace(/<(\/?)x:/g, "<$1"));
  const workbook = parts.get(WORKBOOK);
  if (!workbook) throw new UnprocessableFileError("unreadable_file"); // some other kind of zip

  // A quoted value may hold a bare ">": a sheet named "A > B", a format such as [>=1000].
  const strings = sharedStrings(parts.get("xl/sharedStrings.xml") ?? "");
  const formats = cellFormats(parts.get("xl/styles.xml") ?? "", /<workbookPr\s[^<>]*\bdate1904="(?:1|true)"/.test(workbook));
  const targets = relationships(parts, WORKBOOK);
  const budget = { cells: MAX_CELLS };
  const blocks: Block[] = [];
  const seen = new Set<string>();
  for (const [, attributes] of workbook.matchAll(/<sheet\s((?:"[^"]*"|[^"<>])*)>/g)) {
    const path = targets.get(attribute(attributes!, "r:id") ?? "");
    const xml = path && parts.get(path);
    if (!xml || seen.has(path) || /hidden/i.test(attribute(attributes!, "state") ?? "")) continue;
    seen.add(path);
    // " > " separates sections, so a name may not hold one.
    const name = decodeEntities(attribute(attributes!, "name") ?? "Sheet").replace(/ > /g, " › ");
    for (const block of tableBlocks(name, readRows(xml, strings, formats, budget))) blocks.push(block);
  }
  return blocks;
}

// Text is kept once, in a list the cells point into. A string can be in several runs (part
// of it bold); rPh is the pronunciation of Japanese text, not part of it.
function sharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let phonetic = false;
  for (const [tag, text] of xml.matchAll(/<si(?=[\s/>])|<rPh(?=[\s>])|<\/rPh>|<t(?:\s[^<>]*)?>([^<]*)</g)) {
    if (tag === "<si") strings.push("");
    else if (text === undefined) phonetic = tag === "<rPh";
    else if (!phonetic && strings.length > 0) strings[strings.length - 1] += decodeEntities(text);
  }
  return strings;
}

// How each style shows a number, by the index the cells use.
function cellFormats(xml: string, date1904: boolean): NumberFormat[] {
  const custom = new Map<number, string>();
  for (const [, attributes] of xml.matchAll(/<numFmt\s((?:"[^"]*"|[^"<>])*)>/g)) {
    custom.set(Number(attribute(attributes!, "numFmtId")), decodeEntities(attribute(attributes!, "formatCode") ?? ""));
  }
  const start = xml.indexOf("<cellXfs");
  const used = start < 0 ? "" : xml.slice(start, xml.indexOf("</cellXfs>", start));
  return [...used.matchAll(/<xf\s([^<>]*)>/g)].map(([, attributes]) => {
    const id = Number(attribute(attributes!, "numFmtId") ?? 0);
    return numberFormat(id, custom.get(id), date1904);
  });
}

function readRows(xml: string, strings: string[], formats: NumberFormat[], budget: { cells: number }): Row[] {
  const rows: Row[] = [];
  const merges: string[] = [];
  let row = null as Row | null;
  let column = -1;
  let kind = "n";
  let style = 0;
  let value = "";
  const tags = /<row(?=[\s>])([^<>]*)>|<c(?=[\s/>])([^<>]*)>|<(?:v|t)(?:\s[^<>]*)?>([^<]*)<|(<\/c>)|<mergeCell\s([^<>]*)>/g;
  for (const [, rowTag, cellTag, text, end, merge] of xml.matchAll(tags)) {
    if (rowTag !== undefined) {
      row = { number: Number(/\br="(\d+)"/.exec(rowTag)?.[1] ?? (row?.number ?? 0) + 1), cells: new Map() };
      rows.push(row);
      column = -1;
    } else if (cellTag !== undefined) {
      const letters = /\br="([A-Z]{1,3})\d/.exec(cellTag)?.[1];
      column = letters ? columnIndex(letters) : column + 1;
      kind = /\bt="(\w+)"/.exec(cellTag)?.[1] ?? "n";
      style = Number(/\bs="(\d+)"/.exec(cellTag)?.[1] ?? 0);
      value = "";
    } else if (text !== undefined) {
      value += text;
    } else if (merge !== undefined) {
      merges.push(merge);
    } else if (end && row && value !== "") {
      const cell = readCell(kind, value, strings, formats[style]);
      value = "";
      if (!cell.text.trim()) continue;
      if (--budget.cells < 0) throw new UnprocessableFileError("too_much_text");
      row.cells.set(column, cell);
    }
  }
  // The file should have its rows in order; one that doesn't would get its ranges wrong.
  rows.sort((a, b) => a.number - b.number);
  fillMerged(rows, merges, budget);
  return rows.filter((r) => r.cells.size > 0);
}

function readCell(kind: string, value: string, strings: string[], format: NumberFormat | undefined): Cell {
  if (kind === "s") return { text: strings[Number(value)] ?? "", typed: false };
  if (kind === "b") return { text: value === "1" ? "TRUE" : "FALSE", typed: true };
  if (kind === "n" && Number.isFinite(Number(value))) {
    const number = Number(value);
    // A date is worked with as it is written, 2027-03-01, not as the number behind it.
    const exact = format?.date ? {} : { value: number, ...(format?.code ? { code: format.code } : {}) };
    return { text: format ? format(number) : value, typed: true, ...exact };
  }
  if (kind === "d") return { text: value.replace(/T00:00.*$/, "").replace("T", " "), typed: true };
  return { text: decodeEntities(value), typed: false }; // inline text, a formula's text, an error
}

// A cell merged down over several rows holds its value once, in the first. Each row needs
// it: "Accra" beside twelve months belongs to all twelve.
function fillMerged(rows: Row[], merges: string[], budget: { cells: number }): void {
  const byNumber = new Map(rows.map((r) => [r.number, r]));
  let filled = 0;
  for (const merge of merges) {
    const [, letters, top, bottom] = /ref="([A-Z]{1,3})(\d+):[A-Z]{1,3}(\d+)"/.exec(merge) ?? [];
    const cell = letters && byNumber.get(Number(top))?.cells.get(columnIndex(letters));
    if (!cell) continue;
    for (let n = Number(top) + 1; n <= Math.min(Number(bottom), rows.at(-1)!.number); n++) {
      if (++filled > MAX_MERGED_ROWS) return;
      const row = byNumber.get(n);
      // Only rows that hold something: a title merged over blank rows isn't data.
      if (!row || row.cells.size === 0 || row.cells.has(columnIndex(letters))) continue;
      if (--budget.cells < 0) throw new UnprocessableFileError("too_much_text");
      row.cells.set(columnIndex(letters), { ...cell, repeated: true });
    }
  }
}

const columnIndex = (letters: string) => [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1;
