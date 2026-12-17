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
