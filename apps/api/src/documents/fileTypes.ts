import { isUtf8 } from "node:buffer";
import { extname } from "node:path";
import { AppError, ValidationError } from "../types/errors.js";

const startsWith = (signature: string) => (content: Buffer) =>
  content.subarray(0, signature.length).equals(Buffer.from(signature, "latin1"));
const isText = (content: Buffer) => isUtf8(content) && !content.includes(0);

// The extension picks the type, and the content has to back it up, so a renamed program is
// refused. The client's Content-Type is ignored: it is only a claim. This proves what a
// file starts like, not that it is harmless; text extraction must still treat it as hostile.
// An image goes to the model whole, inside one request of at most 20 MB, and base64 makes it
// a third bigger: 14 MB leaves room. Any phone photo or screenshot is well under.
export const MAX_IMAGE_BYTES = 14 * 1024 * 1024;

const FILE_TYPES: Record<string, { mimeType: string; matches: (content: Buffer) => boolean; maxBytes?: number }> = {
  ".pdf": { mimeType: "application/pdf", matches: startsWith("%PDF-") },
  ".docx": {
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    matches: startsWith("PK\x03\x04"), // a .docx is a zip archive
  },
  ".pptx": {
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    matches: startsWith("PK\x03\x04"), // a zip too
  },
  ".xlsx": {
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    matches: startsWith("PK\x03\x04"),
  },
  // Excel often saves CSV in an older encoding, so only a NUL byte says it isn't text.
  ".csv": { mimeType: "text/csv", matches: (content) => !content.includes(0) },
  ".txt": { mimeType: "text/plain", matches: isText },
  ".md": { mimeType: "text/markdown", matches: isText },
  // Images (ADR-055): read by Gemini, so only types it takes and browsers can show.
  ".png": { mimeType: "image/png", matches: startsWith("\x89PNG\r\n\x1a\n"), maxBytes: MAX_IMAGE_BYTES },
  ".jpg": { mimeType: "image/jpeg", matches: startsWith("\xff\xd8\xff"), maxBytes: MAX_IMAGE_BYTES },
  ".jpeg": { mimeType: "image/jpeg", matches: startsWith("\xff\xd8\xff"), maxBytes: MAX_IMAGE_BYTES },
  ".webp": { mimeType: "image/webp", matches: (c) => startsWith("RIFF")(c) && c.subarray(8, 12).toString("latin1") === "WEBP", maxBytes: MAX_IMAGE_BYTES },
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
  if (type.maxBytes !== undefined && content.length > type.maxBytes) {
    throw new AppError({ code: "FILE_TOO_LARGE", message: `Images can be up to ${type.maxBytes / (1024 * 1024)} MB`, statusCode: 413 });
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
