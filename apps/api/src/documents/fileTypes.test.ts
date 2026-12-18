import { describe, it, expect } from "vitest";
import { detectMimeType, MAX_IMAGE_BYTES, parseFileName } from "./fileTypes.js";

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as { code: string }).code;
  }
  return "no error";
};

describe("detectMimeType", () => {
  it.each([
    ["a.pdf", "%PDF-1.7 ...", "application/pdf"],
    ["A.PDF", "%PDF-1.4", "application/pdf"],
    ["a.docx", "PK\x03\x04rest", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["deck.pptx", "PK\x03\x04rest", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["prices.xlsx", "PK\x03\x04rest", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["export.CSV", "a,b\n1,2", "text/csv"],
    ["a.txt", "héllo", "text/plain"],
    ["notes.v2.md", "# Title", "text/markdown"],
    ["board.png", "\x89PNG\r\n\x1a\nIHDR", "image/png"],
    ["IMG_0042.JPG", "\xff\xd8\xff\xe0JFIF", "image/jpeg"],
    ["shot.jpeg", "\xff\xd8\xff\xe1Exif", "image/jpeg"],
    ["chart.webp", "RIFF\x10\0\0\0WEBPVP8 ", "image/webp"],
  ])("accepts %s", (name, content, mimeType) => {
    expect(detectMimeType(name, Buffer.from(content, mimeType.startsWith("image/") ? "latin1" : "utf8"))).toBe(mimeType);
  });

  it.each([
    ["a program renamed to .pdf", "a.pdf", Buffer.from("MZ\x90")],
    ["a PDF renamed to .docx", "a.docx", Buffer.from("%PDF-1.7")],
    ["text with a NUL byte", "a.txt", Buffer.from("a\0b")],
    ["text that is not UTF-8", "a.md", Buffer.from([0xff, 0xfe, 0x41])],
    ["an old Excel file renamed to .csv", "a.csv", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00])],
    ["a file shorter than its signature", "a.pdf", Buffer.from("%P")],
    ["a PDF renamed to .png", "a.png", Buffer.from("%PDF-1.7")],
    ["a WAV file renamed to .webp", "a.webp", Buffer.from("RIFF\x10\0\0\0WAVEfmt ", "latin1")],
  ])("refuses %s", (_label, name, content) => {
    expect(codeOf(() => detectMimeType(name, content))).toBe("FILE_CONTENT_MISMATCH");
  });

  it("refuses an image too big to send to the model whole", () => {
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1").copy(big);
    expect(codeOf(() => detectMimeType("big.png", big))).toBe("FILE_TOO_LARGE");
  });

  it.each(["a.gif", "a.heic", "a.ppt", "a.exe", "a.html", "a.svg", "noextension", ".pdf", "a.pdf.exe", "a.constructor"])(
    "refuses the unsupported name %s",
    (name) => {
      expect(codeOf(() => detectMimeType(name, Buffer.from("%PDF-")))).toBe("UNSUPPORTED_FILE_TYPE");
    },
  );
});

describe("parseFileName", () => {
  it("decodes Unicode names and trims them", () => {
    expect(parseFileName(encodeURIComponent(" résumé 株.pdf "))).toBe("résumé 株.pdf");
  });

  it.each([
    undefined,
    "",
    "%20",
    "%E0%A4%A",
    "..%2F..%2Fetc.txt",
    "a%5Cb.txt",
    "a%0D%0Ab.txt",
    "a%00.txt",
    `${"x".repeat(252)}.txt`,
  ])("refuses %s", (header) => {
    expect(codeOf(() => parseFileName(header))).toBe("INVALID_FILE_NAME");
  });
});
