import { posix } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { UnprocessableFileError } from "./failure.js";

// What Word, PowerPoint and Excel files share: a zip of XML parts. There is no general XML parser
// here, so there are no external entities to attack; each format reads only its own tags.
const MAX_XML_BYTES = 50 * 1024 * 1024;

// The parts whose name is wanted, as text, by name. Together they can't pass MAX_XML_BYTES.
export function readParts(content: Uint8Array, wanted: (name: string) => boolean): Map<string, string> {
  let total = 0;
  // fflate writes into a buffer of the size the zip declares, so checking that size really
  // does limit memory: a zip bomb that lies about it is cut off, not expanded.
  const files = unzipSync(content, {
    filter: (file) => {
      if (!wanted(file.name)) return false;
      total += file.originalSize;
      return total <= MAX_XML_BYTES;
    },
  });
  if (total > MAX_XML_BYTES) throw new UnprocessableFileError("too_much_text");
  return new Map(Object.entries(files).map(([name, bytes]) => [name, strFromU8(bytes)]));
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (match, hex, dec, name) => {
    if (name) return ENTITIES[name as string] ?? match;
    const code = hex ? parseInt(hex as string, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

// A part's links to others: relationship id to the part's full name in the zip.
export function relationships(parts: Map<string, string>, part: string): Map<string, string> {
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

export const attribute = (attributes: string, name: string) =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1];
