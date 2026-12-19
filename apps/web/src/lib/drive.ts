import { ApiError } from "./api";

// The Google Drive connector, as the API describes it (apps/api/src/http/routes/drive.ts,
// ADR-043).

export type SkipReason = "unsupported_type" | "too_large" | "duplicate" | "download_failed";

export interface DriveConnection {
  status: "choosing_folder" | "active" | "needs_reconnect";
  googleEmail: string;
  folder: { id: string; name: string | null } | null;
  lastSyncedAt: string | null;
  syncing: boolean;
  lastError: string | null;
  files: { synced: number; skipped: number; skippedFiles: { name: string; reason: SkipReason }[] };
}

export interface DriveState {
  available: boolean;
  connection: DriveConnection | null;
}

export interface FolderPage {
  folder: { id: string; name: string };
  folders: { id: string; name: string }[];
  sharedDrives: { id: string; name: string }[];
}

// Back from Google: where the person was connecting, and why it didn't work, if it didn't.
export interface DriveReturn {
  workspaceId: string | null;
  error: string | null;
}

export function driveReturn(hash: string): DriveReturn | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const error = params.get("drive-error");
  if (params.get("drive") !== "connected" && !error) return null;
  return { workspaceId: params.get("workspace") || null, error: error || null };
}

const RETURN_ERRORS: Record<string, string> = {
  cancelled: "Connecting Google Drive was cancelled.",
  drive_not_granted: "Google didn't give Atlas access to Drive. Connect again and leave the Drive box ticked.",
  not_allowed: "You can no longer connect this workspace: ask an owner or admin.",
  unavailable: "Google Drive isn't set up on this server.",
};

export const returnErrorText = (code: string) => RETURN_ERRORS[code] ?? "Connecting Google Drive didn't work. Try again.";

// The API refused because the connection is no longer what the page shows: Google ended the
// access, or a sync found that out while the page was open. Loading it again shows the way
// back ("Connect again") and why; the refusal's own message has no button next to it.
const STALE_CODES = new Set(["DRIVE_ACCESS_REVOKED", "DRIVE_NOT_ACTIVE"]);

export const connectionIsStale = (err: unknown) => err instanceof ApiError && STALE_CODES.has(err.code);

// Why the last sync stopped or fell short, by the code the API keeps.
const SYNC_ERRORS: Record<string, string> = {
  access_revoked: "Google no longer lets Atlas read this Drive. Connect again to resume syncing.",
  connector_not_allowed:
    "The person who connected this folder can no longer manage integrations here, so syncing stopped. Connect again with your account.",
  workspace_archived: "This workspace is archived, so syncing is paused.",
  folder_not_found: "The folder can't be found: it may have been deleted, or unshared from this account. Choose another.",
  drive_api_disabled: "The Google Drive API is turned off for this server, so syncing stopped. Whoever runs Atlas needs to enable it in Google Cloud.",
  drive_unavailable: "Google Drive didn't answer. Atlas will try again shortly.",
  too_many_files: "The folder holds more than 2,000 files, so only the first 2,000 are synced.",
};

export const syncErrorText = (code: string) => SYNC_ERRORS[code] ?? "The last sync didn't finish. Atlas will try again shortly.";

export const SKIP_LABEL: Record<SkipReason, string> = {
  unsupported_type: "Not a PDF, Word, PowerPoint, Excel, CSV, Google Docs, Sheets or Slides, text, Markdown or image file",
  too_large: "Larger than 20 MB, or than the 10 MB Google allows for its own Docs, Sheets and Slides",
  duplicate: "Same content as another document here",
  download_failed: "Couldn't be downloaded; tried again next sync",
};

// "12 documents · 1 left out"
export function fileCounts(files: DriveConnection["files"]): string {
  const docs = `${files.synced} ${files.synced === 1 ? "document" : "documents"}`;
  return files.skipped > 0 ? `${docs} · ${files.skipped} left out` : docs;
}
