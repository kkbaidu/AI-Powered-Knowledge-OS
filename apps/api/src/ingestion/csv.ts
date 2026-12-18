import { isUtf8 } from "node:buffer";
import { UnprocessableFileError } from "./failure.js";
import { tableBlocks, type Row } from "./table.js";
import type { Block } from "./text.js";

const MAX_CELLS = 1_000_000;
const VALUE = /^[-+(]?\s?[^\w\s.,()-]?\s?\d[\d.,\s]*%?\)?$|^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}\b/; // a number, an amount or a date

// Excel saves CSV in the old Windows encoding unless told otherwise.
export const parseCsv = (content: Uint8Array): Block[] =>
  tableBlocks(null, csvRows(isUtf8(content) ? Buffer.from(content).toString("utf8") : windows1252(content)));

// Decoded by hand: Node's own decoder treats it as Latin-1, which loses € and curly quotes.
const FROM_0X80 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
const windows1252 = (content: Uint8Array) =>
  Buffer.from(content).toString("latin1").replace(/[\u0080-\u009f]/g, (c) => FROM_0X80[c.charCodeAt(0) - 0x80]!);

export function csvRows(text: string): Row[] {
  const separator = separatorOf(text);
  const rows: Row[] = [];
  let row: Row = { number: 1, cells: new Map() };
  let column = 0;
  let cells = 0;
  let value = "";
  let quoted = false;
  const endCell = () => {
    const trimmed = value.trim();
    if (trimmed) {
      if (++cells > MAX_CELLS) throw new UnprocessableFileError("too_much_text");
      row.cells.set(column, { text: trimmed, typed: VALUE.test(trimmed) });
    }
    value = "";
    column += 1;
  };
  const endRow = () => {
    endCell();
    if (row.cells.size > 0) rows.push(row);
    row = { number: row.number + 1, cells: new Map() };
    column = 0;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i + 1] === '"') value += text[++i]; // "" is a quote inside quotes
      else quoted = false;
    } else if (ch === '"' && value.trim() === "") {
      quoted = true;
      value = "";
    } else if (ch === separator) {
      endCell();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      value += ch;
    }
  }
  endRow();
  return rows;
}

// Where a comma is the decimal mark, Excel separates with semicolons. The one used most on
// the first lines, outside quotes, is it.
function separatorOf(text: string): string {
  const start = text.slice(0, 5_000).replace(/"[^"]*"/g, "").split(/\r?\n/).slice(0, 5).join("\n");
  const count = (s: string) => start.split(s).length;
  return [",", ";", "\t", "|"].reduce((best, s) => (count(s) > count(best) ? s : best));
}
