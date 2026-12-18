import {
  DRIVE_SCOPE,
  DriveError,
  FOLDER_TYPE,
  type DriveFile,
  type GoogleDrive,
} from "../connectors/googleDrive.js";
import { GoogleAccessRevoked } from "../connectors/googleOAuth.js";

// An in-memory Google Drive for tests: one account, a tree of folders and files, and the
// OAuth steps. Change `files`, `folders` or `revoked` between syncs to play the user's edits.
export function createFakeDrive() {
  const folders = new Map<string, { name: string; parent: string | null }>([["root", { name: "My Drive", parent: null }]]);
  const files = new Map<string, DriveFile & { parent: string; content: Buffer }>();
  const state = {
    email: "lin@example.com",
    scopes: ["openid", "email", DRIVE_SCOPE],
    revoked: false,
    // As when the Google Drive API is turned off in the Cloud project: every Drive call fails.
    apiDisabled: false,
    failDownloads: new Set<string>(),
  };
  const revokedTokens: string[] = [];
  const downloads: string[] = [];
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 16, 12, 0, tick++)).toISOString();

  const drive: GoogleDrive = {
    authorizationUrl: (request, redirectUri) =>
      `https://accounts.example/auth?${new URLSearchParams({ state: request.state, redirect_uri: redirectUri })}`,
    async exchange(code) {
      if (code !== "good-code") throw new DriveError("drive_unavailable", "bad code");
      return { refreshToken: "refresh-token", email: state.email, scopes: state.scopes };
    },
    async accessToken(refreshToken) {
      if (state.revoked || refreshToken !== "refresh-token") throw new GoogleAccessRevoked("revoked");
      return "access-token";
    },
    async revoke(refreshToken) {
      revokedTokens.push(refreshToken);
    },
    async *children(_token, folderId) {
      if (state.apiDisabled) throw new DriveError("drive_api_disabled", "403 accessNotConfigured");
      if (!folders.has(folderId)) throw new DriveError("folder_not_found", "no folder");
      for (const [id, f] of folders) {
        if (f.parent === folderId) yield { id, name: f.name, mimeType: FOLDER_TYPE, size: null, md5: null, modifiedTime: now() };
      }
      for (const f of files.values()) {
        if (f.parent === folderId) {
          yield { id: f.id, name: f.name, mimeType: f.mimeType, size: f.size, md5: f.md5, modifiedTime: f.modifiedTime };
        }
      }
    },
    async folder(_token, folderId) {
      if (state.apiDisabled) throw new DriveError("drive_api_disabled", "403 accessNotConfigured");
      const f = folders.get(folderId);
      if (!f) throw new DriveError("folder_not_found", "no folder");
      return { id: folderId, name: f.name };
    },
    async sharedDrives() {
      return [{ id: "shared-1", name: "Team drive" }];
    },
    async download(_token, file, maxBytes) {
      downloads.push(file.id);
      if (state.failDownloads.has(file.id)) throw new DriveError("drive_unavailable", "503");
      const f = files.get(file.id);
      if (!f) throw new DriveError("folder_not_found", "gone");
      if (f.content.length > maxBytes) throw new DriveError("file_too_large", "too big");
      return f.content;
    },
  };

  const md5 = (content: Buffer) => `md5-${content.toString("base64url").slice(0, 40)}-${content.length}`;
  return {
    drive,
    state,
    revokedTokens,
    downloads,
    addFolder(id: string, name: string, parent = "root") {
      folders.set(id, { name, parent });
    },
    // A plain file (md5 from content) or a Google Doc (no md5; `mimeType` given).
    putFile(id: string, name: string, content: string | Buffer, parent: string, mimeType = "text/plain") {
      const body = typeof content === "string" ? Buffer.from(content) : content;
      const isDoc = mimeType.startsWith("application/vnd.google-apps."); // exported, so no size or MD5
      files.set(id, {
        id,
        name,
        mimeType,
        size: isDoc ? null : body.length,
        md5: isDoc ? null : md5(body),
        modifiedTime: now(),
        parent,
        content: body,
      });
    },
    rename(id: string, name: string) {
      files.get(id)!.name = name;
    },
    removeFile(id: string) {
      files.delete(id);
    },
  };
}
