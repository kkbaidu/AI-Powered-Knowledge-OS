import { describe, expect, it } from "vitest";
import { createFakeDrive } from "../test/drive.js";
import { MAX_IMAGE_BYTES } from "../documents/fileTypes.js";
import { contentKeyOf, importAs, listTree, MAX_FILE_BYTES, planSync } from "./driveSync.js";
import type { DriveFileRow } from "./driveConnections.js";
import type { DriveFile } from "./googleDrive.js";

const file = (over: Partial<DriveFile> = {}): DriveFile => ({
  id: "f1",
  name: "Refunds.pdf",
  mimeType: "application/pdf",
  size: 100,
  md5: "abc",
  modifiedTime: "2026-12-16T10:00:00Z",
  ...over,
});
const known = (over: Partial<DriveFileRow> = {}): DriveFileRow => ({
  connectionId: "c1",
  fileId: "f1",
  name: "Refunds.pdf",
  mimeType: "application/pdf",
  contentKey: "abc",
  sizeBytes: 100,
  documentId: "d1",
  skipped: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

describe("importAs", () => {
  it("names a document so its extension says how to read it", () => {
    expect(importAs(file())).toEqual({ name: "Refunds.pdf" });
    expect(importAs(file({ name: "Handbook", mimeType: "application/vnd.google-apps.document", size: null }))).toEqual({
      name: "Handbook.docx",
    });
    expect(importAs(file({ name: "Q3 review", mimeType: "application/vnd.google-apps.presentation", size: null }))).toEqual({
      name: "Q3 review.pptx",
    });
    expect(importAs(file({ name: "Prices", mimeType: "application/vnd.google-apps.spreadsheet", size: null }))).toEqual({
      name: "Prices.xlsx",
    });
    expect(importAs(file({ name: "export", mimeType: "text/csv" }))).toEqual({ name: "export.csv" });
    expect(importAs(file({ name: "notes", mimeType: "text/markdown" }))).toEqual({ name: "notes.md" });
    expect(importAs(file({ name: "a/b\u0007c.pdf" }))).toEqual({ name: "a-b-c.pdf" });
    expect(importAs(file({ name: "Whiteboard", mimeType: "image/jpeg" }))).toEqual({ name: "Whiteboard.jpg" });
    expect(importAs(file({ name: "chart.png", mimeType: "image/png" }))).toEqual({ name: "chart.png" });
  });

  it("leaves out what Atlas can't read, or what is too big", () => {
    expect(importAs(file({ mimeType: "image/gif" }))).toEqual({ skip: "unsupported_type" });
    expect(importAs(file({ name: "Board", mimeType: "image/jpeg", size: MAX_IMAGE_BYTES + 1 }))).toEqual({ skip: "too_large" });
    expect(importAs(file({ mimeType: "application/vnd.google-apps.form" }))).toEqual({ skip: "unsupported_type" });
    expect(importAs(file({ size: MAX_FILE_BYTES + 1 }))).toEqual({ skip: "too_large" });
  });
});

describe("contentKeyOf", () => {
  it("uses Drive's MD5, or for a Google Doc its modified time", () => {
    expect(contentKeyOf(file())).toBe("abc");
    expect(contentKeyOf(file({ md5: null }))).toBe("modified:2026-12-16T10:00:00Z");
  });
});

describe("planSync", () => {
  it("fetches new files, keeps unchanged ones, renames in place, and removes what is gone", () => {
    const plan = planSync(
      [file({ id: "new", name: "New.pdf" }), file({ id: "f1" }), file({ id: "f2", name: "Renamed.pdf" })],
      [known({ fileId: "f1" }), known({ fileId: "f2", documentId: "d2" }), known({ fileId: "gone", documentId: "d3" })],
    );
    expect(plan.fetch.map((f) => f.file.id)).toEqual(["new"]);
    expect(plan.rename).toEqual([expect.objectContaining({ name: "Renamed.pdf", documentId: "d2" })]);
    expect(plan.remove.map((k) => k.fileId)).toEqual(["gone"]);
    expect(plan.skip).toEqual([]);
  });

  it("fetches a changed file again, with the document it replaces", () => {
    const plan = planSync([file({ md5: "changed" })], [known()]);
    expect(plan.fetch).toEqual([expect.objectContaining({ known: expect.objectContaining({ documentId: "d1" }) })]);
  });

  it("skips a file once, and drops its document if it had one", () => {
    expect(planSync([file({ mimeType: "image/gif" })], []).skip).toEqual([
      expect.objectContaining({ reason: "unsupported_type", documentId: null }),
    ]);
    expect(planSync([file({ mimeType: "image/gif" })], [known({ skipped: "unsupported_type", documentId: null })]).skip).toEqual([]);
    expect(planSync([file({ size: MAX_FILE_BYTES + 1 })], [known()]).skip).toEqual([
      expect.objectContaining({ reason: "too_large", documentId: "d1" }),
    ]);
  });

  it("leaves a duplicate alone until it changes, and retries a failed download", () => {
    expect(planSync([file()], [known({ documentId: null, skipped: "duplicate" })]).fetch).toEqual([]);
    expect(planSync([file({ md5: "new" })], [known({ documentId: null, skipped: "duplicate" })]).fetch).toHaveLength(1);
    expect(planSync([file()], [known({ skipped: "download_failed", contentKey: null })]).fetch).toHaveLength(1);
  });
});

describe("listTree", () => {
  it("collects files through subfolders", async () => {
    const fake = createFakeDrive();
    fake.addFolder("top", "Policies");
    fake.addFolder("sub", "HR", "top");
    fake.putFile("a", "a.txt", "A", "top");
    fake.putFile("b", "b.txt", "B", "sub");
    fake.putFile("outside", "c.txt", "C", "root");
    const { files, truncated } = await listTree(fake.drive, "access-token", "top");
    expect(files.map((f) => f.id).sort()).toEqual(["a", "b"]);
    expect(truncated).toBe(false);
  });
});
