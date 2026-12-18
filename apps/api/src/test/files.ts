import { strToU8, zipSync } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";

// Smallest useful real files, built here so no binary fixtures live in git.
export const docx = (body: string) =>
  Buffer.from(zipSync({ "word/document.xml": strToU8(`<w:document><w:body>${body}</w:body></w:document>`) }));

export interface TestSlide {
  title?: string;
  body?: string; // raw XML: see shape() below
  notes?: string;
  hidden?: boolean;
}

// A text box, or a placeholder when given a type, with one paragraph for each line.
export const shape = (text: string, type?: string) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape"/><p:cNvSpPr/><p:nvPr>${type ? `<p:ph type="${type}"/>` : ""}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${text
    .split("\n")
    .map((line) => `<a:p><a:r><a:rPr lang="en-GB"/><a:t>${line}</a:t></a:r></a:p>`)
    .join("")}</p:txBody></p:sp>`;

// A presentation as PowerPoint lays one out. The files are numbered backwards, so a reader
// that trusts their names instead of the presentation's order gets the slides wrong.
export function pptx(...slides: TestSlide[]): Buffer {
  const files: Record<string, Uint8Array> = {};
  const add = (name: string, xml: string) => (files[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`));
  const link = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const fileNumber = (i: number) => slides.length - i;
  slides.forEach((s, i) => {
    const n = fileNumber(i);
    add(
      `ppt/slides/slide${n}.xml`,
      `<p:sld xmlns:a="a" xmlns:p="p"${s.hidden ? ' show="0"' : ""}><p:cSld><p:spTree>${s.title ? shape(s.title, "title") : ""}${s.body ?? ""}${shape(String(i + 1), "sldNum")}</p:spTree></p:cSld></p:sld>`,
    );
    add(
      `ppt/slides/_rels/slide${n}.xml.rels`,
      `<Relationships>${link("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml")}${s.notes ? link("rId2", "notesSlide", `../notesSlides/notesSlide${n}.xml`) : ""}</Relationships>`,
    );
    if (s.notes) add(`ppt/notesSlides/notesSlide${n}.xml`, `<p:notes>${shape(s.notes, "body")}${shape(String(i + 1), "sldNum")}</p:notes>`);
  });
  add("ppt/presentation.xml", `<p:presentation><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`);
  add("ppt/_rels/presentation.xml.rels", `<Relationships>${slides.map((_, i) => link(`rId${i + 1}`, "slide", `slides/slide${fileNumber(i)}.xml`)).join("")}</Relationships>`);
  return Buffer.from(zipSync(files));
}

// A cell's value: text is stored in the shared list, as Excel does. { n, style } is a number
// with the style of that index in xlsx()'s formats; { xml } is a raw <c> element.
export type TestCell = string | number | null | { n: number; style: number } | { xml: string };
export interface TestSheet {
  name: string;
  rows: (TestCell[] | null)[]; // null: an empty row, left out of the file as Excel does
  state?: "hidden" | "veryHidden";
  merges?: string[];
}

// A workbook as Excel lays one out. Files are numbered backwards, as in pptx().
export function xlsx(sheets: TestSheet[], formats: (number | string)[] = [0], workbookPr = ""): Buffer {
  const strings: string[] = [];
  const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const cell = (value: TestCell, at: string) => {
    if (value === null) return "";
    if (typeof value === "string") return `<c r="${at}" t="s"><v>${strings.push(value) - 1}</v></c>`;
    if (typeof value === "number") return `<c r="${at}"><v>${value}</v></c>`;
    return "xml" in value ? value.xml : `<c r="${at}" s="${value.style}"><v>${value.n}</v></c>`;
  };
  const files: Record<string, Uint8Array> = {};
  const add = (name: string, xml: string) => (files[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`));
  const fileNumber = (i: number) => sheets.length - i;
  sheets.forEach((sheet, i) => {
    const rows = sheet.rows.map((r, n) => (r ? `<row r="${n + 1}">${r.map((v, c) => cell(v, `${String.fromCharCode(65 + c)}${n + 1}`)).join("")}</row>` : "")).join("");
    const merges = sheet.merges ? `<mergeCells>${sheet.merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "";
    add(`xl/worksheets/sheet${fileNumber(i)}.xml`, `<worksheet><sheetData>${rows}</sheetData>${merges}</worksheet>`);
  });
  add("xl/workbook.xml", `<workbook>${workbookPr}<sheets>${sheets.map((s, i) => `<sheet name="${escape(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`);
  add("xl/_rels/workbook.xml.rels", `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${fileNumber(i)}.xml"/>`).join("")}</Relationships>`);
  add("xl/sharedStrings.xml", `<sst>${strings.map((t) => `<si><t xml:space="preserve">${escape(t)}</t></si>`).join("")}</sst>`);
  const custom = formats.map((f, i) => (typeof f === "string" ? `<numFmt numFmtId="${164 + i}" formatCode="${escape(f).replace(/"/g, "&quot;")}"/>` : "")).join("");
  add("xl/styles.xml", `<styleSheet><numFmts>${custom}</numFmts><cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs>${formats.map((f, i) => `<xf numFmtId="${typeof f === "string" ? 164 + i : f}"/>`).join("")}</cellXfs></styleSheet>`);
  return Buffer.from(zipSync(files));
}

// Stands for a scanned page in pdf(): one image covering the whole page, and no text.
export const SCAN = "\u0000scan";

// One string per page; an empty string is a blank page, and SCAN a page that is only an image.
export function pdf(...pages: string[]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((text, i) => {
      // A 1x1 grey inline image, stretched over the page: what a scanner produces, in small.
      const stream = text === SCAN ? "q 600 0 0 800 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI Q" : text ? `BT /F1 12 Tf 50 700 Td (${text}) Tj ET` : "";
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];
  let file = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const offset = file.length;
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  file += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(file, "latin1");
}

export type Placed = [text: string, x: number, y: number];

// A PDF with each text where it is put, drawn in the order given; a list for each page.
export async function placedPdf(...pages: Placed[][]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const texts of pages) {
    const page = doc.addPage([600, 800]);
    for (const [text, x, y] of texts) page.drawText(text, { x, y, size: 10, font });
  }
  return Buffer.from(await doc.save());
}

// Rows of cells at the given columns, drawn cell by cell. A cell with line breaks is wrapped.
export function placedTable(columns: number[], rows: string[][], top = 700, step = 24): Placed[] {
  return rows.flatMap((row, r) => row.flatMap((cell, c) => (cell ? cell.split("\n").map((line, l): Placed => [line, columns[c]!, top - r * step - l * 12]) : [])));
}
