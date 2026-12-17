import type { ImageReader } from "../ai/geminiImages.js";
import { cleanText, type Block } from "./text.js";

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const isImage = (mimeType: string) => (IMAGE_TYPES as readonly string[]).includes(mimeType);

// An image's passages: what it shows, then the words in it, each in its own section so a
// citation says which it came from.
export const SHOWS = "What the image shows";
export const WORDS = "Text in the image";
export async function readImage(reader: ImageReader, image: Uint8Array, mimeType: string): Promise<Block[]> {
  const { kind, text, description } = await reader.read(image, mimeType);
  const blocks: Block[] = [];
  const shows = cleanText(description).trim();
  if (shows) {
    const label = kind === "other" ? "" : `${kind[0]!.toUpperCase()}${kind.slice(1)}. `;
    blocks.push({ text: `${label}${shows}`, section: SHOWS });
  }
  for (const paragraph of cleanText(text).split(/\n[ \t]*\n/)) {
    if (paragraph.trim()) blocks.push({ text: paragraph.trim(), section: WORDS });
  }
  return blocks;
}
