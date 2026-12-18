import { strToU8, zipSync } from "fflate";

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
