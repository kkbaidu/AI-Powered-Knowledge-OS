import { describe, expect, it } from "vitest";
import { createGoogleDrive, DriveError } from "./googleDrive.js";

// Google's answers, trimmed to the fields Atlas reads.
const answer = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const folderWith = (fetch: typeof globalThis.fetch) =>
  createGoogleDrive({ clientId: "id", clientSecret: "secret", fetch }).folder("token", "f1");

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (err: unknown) => (err instanceof DriveError ? err.code : err),
  );

describe("Drive errors", () => {
  it("names a Drive API turned off in the Cloud project", async () => {
    const disabled = {
      error: {
        code: 403,
        errors: [{ reason: "accessNotConfigured" }],
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
      },
    };
    expect(await codeOf(folderWith(answer(403, disabled)))).toBe("drive_api_disabled");
    expect(await codeOf(folderWith(answer(403, { error: { details: [{ reason: "SERVICE_DISABLED" }] } })))).toBe(
      "drive_api_disabled",
    );
  });

  it("keeps a missing folder, and other refusals, apart from it", async () => {
    expect(await codeOf(folderWith(answer(404, { error: { code: 404 } })))).toBe("folder_not_found");
    expect(await codeOf(folderWith(answer(403, { error: { errors: [{ reason: "insufficientFilePermissions" }] } })))).toBe(
      "drive_unavailable",
    );
    expect(await codeOf(folderWith(async () => new Response("not json", { status: 403 })))).toBe("drive_unavailable");
    expect(await codeOf(folderWith(answer(500, {})))).toBe("drive_unavailable");
  });
});

describe("downloading", () => {
  const file = (mimeType: string) => ({ id: "f1", name: "Deck", mimeType, size: null, md5: null, modifiedTime: "2026-12-18T10:00:00Z" });
  const download = (fetch: typeof globalThis.fetch, mimeType: string) =>
    createGoogleDrive({ clientId: "id", clientSecret: "secret", fetch }).download("token", file(mimeType), 100);

  it("exports Google Slides and Sheets as Office files, and downloads other files as they are", async () => {
    const urls: URL[] = [];
    const fetch: typeof globalThis.fetch = async (url) => {
      urls.push(new URL(url as string));
      return new Response("bytes");
    };
    expect((await download(fetch, "application/vnd.google-apps.presentation")).toString()).toBe("bytes");
    await download(fetch, "application/pdf");
    await download(fetch, "application/vnd.google-apps.spreadsheet");
    expect(urls[0]!.pathname).toMatch(/\/f1\/export$/);
    expect(urls[0]!.searchParams.get("mimeType")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(urls[1]!.pathname).toMatch(/\/f1$/);
    expect(urls[2]!.searchParams.get("mimeType")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });

  it("says a deck too large for Google to export is too large, not broken", async () => {
    const tooLarge = { error: { code: 403, errors: [{ reason: "exportSizeLimitExceeded" }] } };
    expect(await codeOf(download(answer(403, tooLarge), "application/vnd.google-apps.presentation"))).toBe("file_too_large");
  });
});
