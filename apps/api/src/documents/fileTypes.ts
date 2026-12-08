import { isUtf8 } from "node:buffer";
import { extname } from "node:path";
import { AppError, ValidationError } from "../types/errors.js";

const startsWith = (signature: string) => (content: Buffer) =>
  content.subarray(0, signature.length).equals(Buffer.from(signature, "latin1"));
const isText = (content: Buffer) => isUtf8(content) && !content.includes(0);

// The extension picks the type, and the content has to back it up, so a renamed program is
// refused. The client's Content-Type is ignored: it is only a claim. This proves what a
// file starts like, not that it is harmless; text extraction must still treat it as hostile.
const FILE_TYPES: Record<string, { mimeType: string; matches: (content: Buffer) => boolean }> = {
  ".pdf": { mimeType: "application/pdf", matches: startsWith("%PDF-") },
  ".docx": {
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    matches: startsWith("PK\x03\x04"), // a .docx is a zip archive
  },
  ".txt": { mimeType: "text/plain", matches: isText },
  ".md": { mimeType: "text/markdown", matches: isText },
};

export function detectMimeType(name: string, content: Buffer): string {
  const type = FILE_TYPES[extname(name).toLowerCase()];
  if (!type) {
    throw new AppError({
      code: "UNSUPPORTED_FILE_TYPE",
      message: `Supported file types: ${Object.keys(FILE_TYPES).join(", ")}`,
      statusCode: 415,
    });
  }
  if (!type.matches(content)) {
    throw new ValidationError("The file's content does not match its extension", undefined, "FILE_CONTENT_MISMATCH");
  }
  return type.mimeType;
}

// The name arrives percent-encoded in a header, since headers cannot carry most Unicode.
// Not in the URL: URLs are logged, and a file name can be confidential.
export function parseFileName(header: string | undefined): string {
  let name = "";
  try {
    name = decodeURIComponent(header ?? "").trim();
  } catch {
    // malformed percent-encoding: reported below
  }
  if (name.length === 0 || name.length > 255 || /[\p{Cc}/\\]/u.test(name)) {
    throw new ValidationError(
      "X-File-Name must be a percent-encoded file name without slashes, at most 255 characters",
      undefined,
      "INVALID_FILE_NAME",
    );
  }
  return name;
}
