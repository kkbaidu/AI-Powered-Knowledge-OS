import { describe, expect, it } from "vitest";
import { failureText, fileKind, fileProblem, formatSize, inProgress, isImageName, isImageType, MAX_FILE_BYTES, MAX_IMAGE_BYTES, openBlocker, openFailure, openLabel, readLayout, toReadAgain } from "./documents";

describe("fileProblem", () => {
  it.each(["Policy.pdf", "notes.MD", "a.b.docx", "Pitch.pptx", "Prices.xlsx", "export.csv", "readme.txt", "board.png", "IMG_0042.JPG", "shot.jpeg", "chart.webp"])("accepts %s", (name) => {
    expect(fileProblem({ name, size: 10 })).toBeNull();
  });

  it.each(["photo.gif", "photo.heic", "archive.zip", "pdf", ".md", "notes.md.exe"])("refuses %s by its type", (name) => {
    expect(fileProblem({ name, size: 10 })).toMatch(/Only PDF/);
  });

  it("refuses empty and oversized files, and accepts exactly 20 MB", () => {
    expect(fileProblem({ name: "a.txt", size: 0 })).toBe("This file is empty.");
    expect(fileProblem({ name: "a.pdf", size: MAX_FILE_BYTES + 1 })).toBe("Files can be up to 20 MB.");
    expect(fileProblem({ name: "a.pdf", size: MAX_FILE_BYTES })).toBeNull();
  });

  it("holds images to their own, lower limit", () => {
    expect(fileProblem({ name: "board.png", size: MAX_IMAGE_BYTES })).toBeNull();
    expect(fileProblem({ name: "board.png", size: MAX_IMAGE_BYTES + 1 })).toBe("Images can be up to 14 MB.");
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
    expect(fileKind("application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe("PowerPoint");
    expect(fileKind("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("Excel");
    expect(fileKind("text/csv")).toBe("CSV");
    expect(fileKind("text/markdown")).toBe("Markdown");
    expect(fileKind("image/jpeg")).toBe("Image");
    expect(isImageType("image/webp") && !isImageType("image/svg+xml")).toBe(true);
    expect(isImageName("Board.PNG") && !isImageName("png")).toBe(true);
  });

  it("says where a source opens", () => {
    const at = (name: string, section: string | null, page: number | null = null) => openLabel({ document: { name }, section, page });
    expect(at("a.pdf", null, 3)).toBe("Open at page 3");
    expect(at("Plan.PPTX", "Slide 12: Costs > Speaker notes")).toBe("Open at slide 12");
    expect(at("Guide.docx", "Slide 2: Safety")).toBe("Open in document");
    expect(at("Prices.xlsx", "Retail, rows 31–60 of 412")).toBe("Open at row 31");
    expect(at("export.csv", "Rows 1–30 of 90")).toBe("Open at row 1");
    expect(at("Guide.docx", "Table 2, rows 1–3 of 3")).toBe("Open in document");
    expect(at("board.png", null)).toBe("Open the image");
  });

  it("knows which are still being worked on", () => {
    expect(inProgress({ status: "uploaded", rereading: false })).toBe(true);
    expect(inProgress({ status: "processing", rereading: false })).toBe(true);
    expect(inProgress({ status: "ready", rereading: false })).toBe(false);
    expect(inProgress({ status: "failed", rereading: false })).toBe(false);
    expect(inProgress({ status: "ready", rereading: true })).toBe(true); // being read again
  });

  it("counts the documents worth reading again, not those already on their way", () => {
    expect(toReadAgain([{ outdated: true, rereading: false }, { outdated: true, rereading: true }, { outdated: false, rereading: false }])).toBe(1);
  });

  it("explains every failure, with something to do", () => {
    expect(failureText("no_text")).toMatch(/scanned pages/);
    expect(failureText("too_many_scanned_pages")).toMatch(/100 scanned pages/);
    expect(failureText(null)).toMatch(/may have passed/);
  });
});

describe("openBlocker", () => {
  it("lets a document Atlas has read be opened", () => {
    expect(openBlocker({ status: "ready" })).toBeNull();
  });

  it.each(["uploaded", "processing"] as const)("says a %s document opens once it's read", (status) => {
    expect(openBlocker({ status })).toBe("It can be opened once Atlas has read it.");
  });

  it("says a failed document can't be opened, and where the original is", () => {
    expect(openBlocker({ status: "failed" })).toMatch(/can’t be opened here.*Download has the original/);
  });
});

describe("openFailure", () => {
  it("tells a missing or hidden document from one not read yet, and from anything else", () => {
    expect(openFailure(404)).toBe("gone");
    expect(openFailure(409)).toBe("unread");
    expect(openFailure(500)).toBe("failed");
    expect(openFailure(null)).toBe("failed");
  });
});

describe("readLayout", () => {
  it("reads a stored grid", () => {
    expect(readLayout("grid")).toBe("grid");
  });

  it("falls back to the list for nothing stored, or anything else", () => {
    for (const stored of [null, "list", "", "Grid", "tiles"]) expect(readLayout(stored)).toBe("list");
  });
});
