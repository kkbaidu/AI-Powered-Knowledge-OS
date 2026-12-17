import { describe, expect, it } from "vitest";
import { failureText, fileKind, fileProblem, formatSize, inProgress, MAX_FILE_BYTES } from "./documents";

describe("fileProblem", () => {
  it.each(["Policy.pdf", "notes.MD", "a.b.docx", "readme.txt"])("accepts %s", (name) => {
    expect(fileProblem({ name, size: 10 })).toBeNull();
  });

  it.each(["photo.png", "archive.zip", "pdf", ".md", "notes.md.exe"])("refuses %s by its type", (name) => {
    expect(fileProblem({ name, size: 10 })).toMatch(/Only PDF/);
  });

  it("refuses empty and oversized files, and accepts exactly 20 MB", () => {
    expect(fileProblem({ name: "a.txt", size: 0 })).toBe("This file is empty.");
    expect(fileProblem({ name: "a.pdf", size: MAX_FILE_BYTES + 1 })).toBe("Files can be up to 20 MB.");
    expect(fileProblem({ name: "a.pdf", size: MAX_FILE_BYTES })).toBeNull();
  });
});

describe("formatSize", () => {
  it.each([
    [512, "512 B"],
    [2048, "2 KB"],
    [1536 * 1024, "1.5 MB"],
    [15 * 1024 * 1024, "15 MB"],
  ])("%i bytes is %s", (bytes, text) => expect(formatSize(bytes)).toBe(text));
});

describe("documents", () => {
  it("names the kind of file from its type", () => {
    expect(fileKind("application/pdf")).toBe("PDF");
    expect(fileKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe("Word");
    expect(fileKind("text/markdown")).toBe("Markdown");
  });

  it("knows which are still being worked on", () => {
    expect(inProgress({ status: "uploaded" })).toBe(true);
    expect(inProgress({ status: "processing" })).toBe(true);
    expect(inProgress({ status: "ready" })).toBe(false);
    expect(inProgress({ status: "failed" })).toBe(false);
  });

  it("explains every failure, with something to do", () => {
    expect(failureText("no_text")).toMatch(/scanned pages/);
    expect(failureText("too_many_scanned_pages")).toMatch(/100 scanned pages/);
    expect(failureText(null)).toMatch(/add it again/);
  });
});
