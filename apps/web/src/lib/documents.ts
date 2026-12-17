import type { AtlasDocument, DocumentStatus } from "./types";

// What the API accepts (apps/api/src/documents/fileTypes.ts, MAX_FILE_SIZE). Checked here
// first so a wrong file fails at once, without sending 20 MB; the API checks again.
export const FILE_TYPES = [".pdf", ".docx", ".txt", ".md"] as const;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const ACCEPT = FILE_TYPES.join(",");

export function fileProblem(file: { name: string; size: number }): string | null {
  const dot = file.name.lastIndexOf(".");
  const ext = dot > 0 ? file.name.slice(dot).toLowerCase() : "";
  if (!(FILE_TYPES as readonly string[]).includes(ext)) return "Only PDF, Word (.docx), text and Markdown files can be added.";
  if (file.size === 0) return "This file is empty.";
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
  if (mimeType === "text/markdown") return "Markdown";
  if (mimeType === "text/plain") return "Text";
  return "File";
}

export const STATUS_LABEL: Record<DocumentStatus, string> = {
  uploaded: "Waiting",
  processing: "Processing",
  ready: "Ready",
  failed: "Failed",
};

// Still being worked on in the background: the list looks again until these settle.
export const inProgress = (d: Pick<AtlasDocument, "status">) => d.status === "uploaded" || d.status === "processing";

// Why processing gave up, and what to do about it.
export function failureText(reason: AtlasDocument["failureReason"]): string {
  switch (reason) {
    case "unreadable_file":
      return "The file could not be opened. It may be damaged or password-protected.";
    case "no_text":
      return "No text was found, not even on its scanned pages.";
    case "too_many_scanned_pages":
      return "It has more than 100 scanned pages to read. Split it into smaller files.";
    case "too_much_text":
      return "The file has more text than one document may hold. Split it into smaller files.";
    default:
      return "Processing kept failing. Delete it and add it again.";
  }
}
