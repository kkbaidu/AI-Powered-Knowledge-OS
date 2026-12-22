import type { AtlasDocument, DocumentStatus } from "./types";

// What the API accepts (apps/api/src/documents/fileTypes.ts, MAX_FILE_SIZE). Checked here
// first so a wrong file fails at once, without sending 20 MB; the API checks again.
export const FILE_TYPES = [".pdf", ".docx", ".pptx", ".xlsx", ".csv", ".txt", ".md", ".png", ".jpg", ".jpeg", ".webp"] as const;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
// An image is sent to the model whole, so it has a lower limit (MAX_IMAGE_BYTES in the API).
export const MAX_IMAGE_BYTES = 14 * 1024 * 1024;
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];

export const isImageType = (mimeType: string) => ["image/png", "image/jpeg", "image/webp"].includes(mimeType);
export const isSheetType = (mimeType: string) => mimeType.includes("spreadsheetml") || mimeType === "text/csv";
export const isImageName = (name: string) => IMAGE_EXTENSIONS.includes(extensionOf(name));
export const isSheetName = (name: string) => [".xlsx", ".csv"].includes(extensionOf(name));
function extensionOf(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}
export const ACCEPT = FILE_TYPES.join(",");

export function fileProblem(file: { name: string; size: number }): string | null {
  const ext = extensionOf(file.name);
  if (!(FILE_TYPES as readonly string[]).includes(ext)) {
    return "Only PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), CSV, text, Markdown and image (PNG, JPEG, WebP) files can be added.";
  }
  if (file.size === 0) return "This file is empty.";
  if (IMAGE_EXTENSIONS.includes(ext) && file.size > MAX_IMAGE_BYTES) return "Images can be up to 14 MB.";
  if (file.size > MAX_FILE_BYTES) return "Files can be up to 20 MB.";
  return null;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

// The kind of file, short, from its type (the name's extension can lie; the API checked it).
export function fileKind(mimeType: string): string {
  if (mimeType === "application/pdf") return "PDF";
  if (mimeType.includes("wordprocessingml")) return "Word";
  if (mimeType.includes("presentationml")) return "PowerPoint";
  if (mimeType.includes("spreadsheetml")) return "Excel";
  if (mimeType === "text/csv") return "CSV";
  if (mimeType === "text/markdown") return "Markdown";
  if (mimeType === "text/plain") return "Text";
  if (isImageType(mimeType)) return "Image";
  return "File";
}

// Where "open the source" leads. A slide is a section named "Slide 3: Pricing" (the API's
// ingestion/pptx.ts), and rows one named "Prices, rows 31–60 of 412" (table.ts). Only in those
// kinds of file: a Word heading can read like that too.
export function openLabel(source: { document: { name: string } | null; section: string | null; page: number | null }): string {
  if (source.page) return `Open at page ${source.page}`;
  const name = source.document?.name ?? "";
  if (isImageName(name)) return "Open the image";
  const slide = extensionOf(name) === ".pptx" ? /^Slide (\d+)/.exec(source.section ?? "")?.[1] : undefined;
  if (slide) return `Open at slide ${slide}`;
  const row = isSheetName(name) ? /\brows (\d+)–\d+ of \d+$/i.exec(source.section ?? "")?.[1] : undefined;
  return row ? `Open at row ${row}` : "Open in document";
}

export const STATUS_LABEL: Record<DocumentStatus, string> = {
  uploaded: "Waiting",
  processing: "Processing",
  ready: "Ready",
  failed: "Failed",
};

// Still being worked on in the background: the list looks again until these settle.
export const inProgress = (d: Pick<AtlasDocument, "status" | "rereading">) => d.status === "uploaded" || d.status === "processing" || d.rereading;

// Documents worth reading again, leaving out those already on their way.
export const toReadAgain = (list: Pick<AtlasDocument, "outdated" | "rereading">[]) => list.filter((d) => d.outdated && !d.rereading).length;

// Why processing gave up, and what to do about it.
export function failureText(reason: AtlasDocument["failureReason"]): string {
  switch (reason) {
    case "unreadable_file":
      return "The file could not be opened. It may be damaged or password-protected.";
    case "no_text":
      return "Nothing could be read from it: no text, not even on scanned pages or in the image.";
    case "too_many_scanned_pages":
      return "It has more than 100 scanned pages to read. Split it into smaller files.";
    case "too_much_text":
      return "The file has more text than one document may hold. Split it into smaller files.";
    default:
      return "Processing kept failing. The cause may have passed.";
  }
}

// Opening a document from its workspace's list (ADR-073). Only a document Atlas has read has
// passages to show; until then, why it can't be opened, said in the row.
export function openBlocker(doc: Pick<AtlasDocument, "status">): string | null {
  switch (doc.status) {
    case "ready":
      return null;
    case "failed":
      return "It can’t be opened here, as Atlas couldn’t read it. Download has the original.";
    default:
      return "It can be opened once Atlas has read it.";
  }
}

export type OpenFailure = "gone" | "unread" | "failed";

// What the viewer says when the document doesn't open: deleted or out of sight (404), not
// read yet after all (409, such as when it is being read again from the start), or anything else.
export function openFailure(status: number | null): OpenFailure {
  if (status === 404) return "gone";
  if (status === 409) return "unread";
  return "failed";
}

// How a workspace's documents are shown (ADR-074): rows, or tiles to tell files apart at a
// glance. A preference of this browser, the same in every workspace; not part of the address,
// as a shared link should open the way the reader likes to see it.
export type DocumentsLayout = "list" | "grid";
export const LAYOUT_KEY = "atlas.documentsLayout";

// Anything stored that isn't a layout (an old value, someone's edit) is the list, as before.
export const readLayout = (stored: string | null): DocumentsLayout => (stored === "grid" ? "grid" : "list");
