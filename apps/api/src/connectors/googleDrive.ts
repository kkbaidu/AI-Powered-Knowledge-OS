import { codeChallenge, type AuthorizationRequest } from "../auth/google.js";

// Google Drive, as the connector needs it (ADR-043): an OAuth flow that yields a refresh
// token for one Google account, and read-only calls on that account's files. Production
// talks to Google over HTTPS; tests pass a fake with the same shape (test/drive.ts).

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/drive/v3";

// Read-only, and every file the account can see: a folder's later files can only be
// read with this scope (drive.file covers only files picked one by one). Google lists it
// as restricted, which needs its verification before the app is public (ADR-043).
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
export const FOLDER_TYPE = "application/vnd.google-apps.folder";
export const GOOGLE_DOC_TYPE = "application/vnd.google-apps.document";
export const GOOGLE_SLIDES_TYPE = "application/vnd.google-apps.presentation";
export const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const GOOGLE_SHEETS_TYPE = "application/vnd.google-apps.spreadsheet";
export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// Google's own files have no bytes to download: they're exported as the Office format.
const EXPORT_AS: Record<string, string> = { [GOOGLE_DOC_TYPE]: DOCX_TYPE, [GOOGLE_SLIDES_TYPE]: PPTX_TYPE, [GOOGLE_SHEETS_TYPE]: XLSX_TYPE };

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: number | null; // null for Google Docs, Sheets and Slides, which have no stored size
  md5: string | null; // null for Google Docs, Sheets and Slides
  modifiedTime: string;
}

export interface DriveFolder {
  id: string;
  name: string;
}

// Google no longer accepts the refresh token: revoked, expired, or the password changed.
// Nothing works until someone connects again.
export class DriveAccessRevoked extends Error {
  override name = "DriveAccessRevoked";
}
// A call failed for a reason worth naming to the person: e.g. the folder was deleted, or
// the account lost access to it. `code` is stored, never Google's message.
export class DriveError extends Error {
  override name = "DriveError";
  constructor(
    readonly code: "folder_not_found" | "drive_api_disabled" | "drive_unavailable" | "file_too_large",
    message: string,
  ) {
    super(message);
  }
}

// Why a Drive call failed, from Google's answer. A 403 can mean the Google Drive API is
// turned off in the Cloud project that owns the client ID: a setup fault, not a Drive one,
// and worth naming so nobody goes looking for a folder that is fine.
export async function driveFailure(res: Response, what: string): Promise<DriveError> {
  if (res.status === 404) return new DriveError("folder_not_found", `Drive answered 404 for ${what}`);
  if (res.status === 403) {
    const body = (await res.json().catch(() => null)) as {
      error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] };
    } | null;
    const reasons = [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])].map((e) => e.reason);
    if (reasons.includes("accessNotConfigured") || reasons.includes("SERVICE_DISABLED")) {
      return new DriveError("drive_api_disabled", `The Google Drive API is disabled (${what})`);
    }
    // Google exports its own files only up to 10 MB, which a deck full of pictures passes.
    if (reasons.includes("exportSizeLimitExceeded")) return new DriveError("file_too_large", "Too large for Google to export");
  }
  return new DriveError("drive_unavailable", `Drive answered ${res.status} for ${what}`);
}

export interface GoogleDrive {
  authorizationUrl(request: AuthorizationRequest, redirectUri: string): string;
  // Swaps the code for a refresh token. `scopes` is what the person actually granted:
  // Google lets them untick Drive on the consent screen.
  exchange(
    code: string,
    request: AuthorizationRequest,
    redirectUri: string,
  ): Promise<{ refreshToken: string; email: string; scopes: string[] }>;
  accessToken(refreshToken: string): Promise<string>;
  revoke(refreshToken: string): Promise<void>;
  // A folder's direct children: files and folders, not in the trash.
  children(token: string, folderId: string): AsyncIterable<DriveFile>;
  folder(token: string, folderId: string): Promise<DriveFolder>;
  // Shared drives the account belongs to: tops of the folder picker beside My Drive.
  sharedDrives(token: string): Promise<DriveFolder[]>;
  // The file's bytes; a Google Doc exported as .docx, Slides as .pptx, Sheets as .xlsx. Refuses past `maxBytes`.
  download(token: string, file: DriveFile, maxBytes: number): Promise<Buffer>;
}

interface Options {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

export function createGoogleDrive({ clientId, clientSecret, fetch: doFetch = fetch }: Options): GoogleDrive {
  const call = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(30_000) });

  async function api<T>(token: string, path: string, params: Record<string, string>): Promise<T> {
    const res = await call(`${API}${path}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw await driveFailure(res, path);
    return (await res.json()) as T;
  }

  async function tokens(body: Record<string, string>) {
    const res = await call(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...body, client_id: clientId, client_secret: clientSecret }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (json.error === "invalid_grant") throw new DriveAccessRevoked("Google refused the refresh token");
    if (!res.ok) throw new DriveError("drive_unavailable", `Google token endpoint answered ${res.status}`);
    return json;
  }

  return {
    authorizationUrl(request, redirectUri) {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: `openid email ${DRIVE_SCOPE}`,
        state: request.state,
        code_challenge: codeChallenge(request.codeVerifier),
        code_challenge_method: "S256",
        // offline + consent: Google sends a refresh token only on a fresh consent.
        access_type: "offline",
        prompt: "consent select_account",
        include_granted_scopes: "false",
      });
      return `${AUTHORIZE_URL}?${params}`;
    },

    async exchange(code, request, redirectUri) {
      const json = await tokens({
        grant_type: "authorization_code",
        code,
        code_verifier: request.codeVerifier,
        redirect_uri: redirectUri,
      }).catch((err: unknown) => {
        // A refused code is a failed connection, not a revoked one.
        throw err instanceof DriveAccessRevoked ? new DriveError("drive_unavailable", "Google refused the code") : err;
      });
      const { refresh_token: refreshToken, id_token: idToken, scope } = json;
      if (typeof refreshToken !== "string" || typeof idToken !== "string") {
        throw new DriveError("drive_unavailable", "Google sent no refresh token or ID token");
      }
      // Straight from Google's token endpoint over TLS, and used only to show which
      // account is connected, so its claims are read without checking the signature
      // (OpenID Connect Core 3.1.3.7 allows this for the token endpoint's own response).
      const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
      return {
        refreshToken,
        email: typeof claims.email === "string" ? claims.email.toLowerCase() : "unknown",
        scopes: typeof scope === "string" ? scope.split(" ") : [],
      };
    },

    async accessToken(refreshToken) {
      const json = await tokens({ grant_type: "refresh_token", refresh_token: refreshToken });
      if (typeof json.access_token !== "string") throw new DriveError("drive_unavailable", "Google sent no access token");
      return json.access_token;
    },

    async revoke(refreshToken) {
      await call(REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken }),
      });
    },

    async *children(token, folderId) {
      let pageToken: string | undefined;
      do {
        const page = await api<{
          nextPageToken?: string;
          files: { id: string; name: string; mimeType: string; size?: string; md5Checksum?: string; modifiedTime: string }[];
        }>(token, "/files", {
          // Drive ids are [A-Za-z0-9_-]; checked anyway, since this is a query language.
          q: `'${folderId.replace(/[^\w-]/g, "")}' in parents and trashed = false`,
          fields: "nextPageToken, files(id, name, mimeType, size, md5Checksum, modifiedTime)",
          pageSize: "1000",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          corpora: "allDrives",
          ...(pageToken ? { pageToken } : {}),
        });
        for (const f of page.files) {
          yield {
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            size: f.size ? Number(f.size) : null,
            md5: f.md5Checksum ?? null,
            modifiedTime: f.modifiedTime,
          };
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
    },

    async folder(token, folderId) {
      const f = await api<{ id: string; name: string; mimeType: string }>(token, `/files/${encodeURIComponent(folderId)}`, {
        fields: "id, name, mimeType",
        supportsAllDrives: "true",
      });
      if (f.mimeType !== FOLDER_TYPE) throw new DriveError("folder_not_found", "Not a folder");
      return { id: f.id, name: f.name };
    },

    async sharedDrives(token) {
      const { drives } = await api<{ drives?: DriveFolder[] }>(token, "/drives", { pageSize: "100", fields: "drives(id, name)" });
      return drives ?? [];
    },

    async download(token, file, maxBytes) {
      const exportAs = EXPORT_AS[file.mimeType];
      const path = exportAs
        ? `/files/${encodeURIComponent(file.id)}/export?${new URLSearchParams({ mimeType: exportAs })}`
        : `/files/${encodeURIComponent(file.id)}?${new URLSearchParams({ alt: "media", supportsAllDrives: "true" })}`;
      const res = await call(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw await driveFailure(res, "a download");
      if (!res.body) throw new DriveError("drive_unavailable", "Drive sent an empty download");
      // Read up to the limit and stop: a file can grow between listing and download.
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.length;
        if (total > maxBytes) throw new DriveError("file_too_large", "The file is larger than the limit");
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    },
  };
}
