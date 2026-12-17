import { describe, expect, it } from "vitest";
import { driveReturn, fileCounts, returnErrorText, syncErrorText } from "./drive";

describe("driveReturn", () => {
  it("reads where the person was connecting, and what went wrong", () => {
    expect(driveReturn("#drive=connected&workspace=w1")).toEqual({ workspaceId: "w1", error: null });
    expect(driveReturn("#drive-error=cancelled&workspace=w1")).toEqual({ workspaceId: "w1", error: "cancelled" });
    expect(driveReturn("#drive-error=failed")).toEqual({ workspaceId: null, error: "failed" });
  });

  it("is null for any other link", () => {
    expect(driveReturn("")).toBeNull();
    expect(driveReturn("#invitation=abc")).toBeNull();
    expect(driveReturn("#drive=other")).toBeNull();
  });
});

describe("messages", () => {
  it("explains known codes, and falls back for others", () => {
    expect(returnErrorText("cancelled")).toMatch(/cancelled/);
    expect(returnErrorText("whatever")).toMatch(/Try again/);
    expect(syncErrorText("access_revoked")).toMatch(/Connect again/);
    expect(syncErrorText("drive_api_disabled")).toMatch(/Google Drive API is turned off/);
    expect(syncErrorText("new_code")).toMatch(/try again/);
  });

  it("counts what came in and what was left out", () => {
    expect(fileCounts({ synced: 1, skipped: 0, skippedFiles: [] })).toBe("1 document");
    expect(fileCounts({ synced: 12, skipped: 2, skippedFiles: [] })).toBe("12 documents · 2 left out");
  });
});
