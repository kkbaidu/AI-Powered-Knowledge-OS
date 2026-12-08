import { describe, it, expect } from "vitest";
import { detectMimeType, parseFileName } from "./fileTypes.js";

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
    ["a.txt", "héllo", "text/plain"],
    ["notes.v2.md", "# Title", "text/markdown"],
  ])("accepts %s", (name, content, mimeType) => {
    expect(detectMimeType(name, Buffer.from(content))).toBe(mimeType);
  });

  it.each([
    ["a program renamed to .pdf", "a.pdf", Buffer.from("MZ\x90")],
    ["a PDF renamed to .docx", "a.docx", Buffer.from("%PDF-1.7")],
    ["text with a NUL byte", "a.txt", Buffer.from("a\0b")],
    ["text that is not UTF-8", "a.md", Buffer.from([0xff, 0xfe, 0x41])],
    ["a file shorter than its signature", "a.pdf", Buffer.from("%P")],
  ])("refuses %s", (_label, name, content) => {
    expect(codeOf(() => detectMimeType(name, content))).toBe("FILE_CONTENT_MISMATCH");
  });

  it.each(["a.exe", "a.html", "a.svg", "noextension", ".pdf", "a.pdf.exe", "a.constructor"])(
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
