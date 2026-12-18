import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { documents } from "../db/schema/index.js";
import { deleteDocument, uploadDocument, type DocumentDeps } from "../documents/documents.service.js";
import type { SecretBox } from "../infra/secretBox.js";
import { logger } from "../logger.js";
import { AppError, NotFoundError } from "../types/errors.js";
import {
  connectorStillAllowed,
  deleteDriveFile,
  finishSync,
  heartbeat,
  listDriveFiles,
  saveDriveFile,
  type DriveConnection,
  type DriveFileRow,
} from "./driveConnections.js";
import {
  DOCX_TYPE,
  DriveError,
  FOLDER_TYPE,
  GOOGLE_DOC_TYPE,
  GOOGLE_SHEETS_TYPE,
  GOOGLE_SLIDES_TYPE,
  PPTX_TYPE,
  type DriveFile,
  type GoogleDrive,
  XLSX_TYPE,
} from "./googleDrive.js";
import { GoogleAccessRevoked } from "./googleOAuth.js";
import { MAX_IMAGE_BYTES } from "../documents/fileTypes.js";

export const MAX_FILE_BYTES = 20 * 1024 * 1024; // as an upload (MAX_FILE_SIZE)
export const MAX_FILES = 2_000;
const MAX_FOLDERS = 500;
const HEARTBEAT_MS = 60_000;

export const REFRESH_TOKEN_CONTEXT = "drive.refresh_token";

// The kinds of file Atlas can read, by Drive's type, and the extension the document gets.
const IMPORTABLE: Record<string, string> = {
  "application/pdf": ".pdf",
  [DOCX_TYPE]: ".docx",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/x-markdown": ".md",
  [XLSX_TYPE]: ".xlsx",
  [GOOGLE_SHEETS_TYPE]: ".xlsx", // exported as Excel: keeps every sheet, where CSV keeps one
  "text/csv": ".csv",
  [PPTX_TYPE]: ".pptx",
  [GOOGLE_SLIDES_TYPE]: ".pptx", // exported as PowerPoint: keeps the slides and notes
  [GOOGLE_DOC_TYPE]: ".docx", // exported as Word: keeps the headings
  // Images (ADR-055): a photo of a whiteboard or a screenshot in the folder is a source too.
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
};

type Skip = NonNullable<DriveFileRow["skipped"]>;

// The name the document gets: Drive's name, safe as a file name, ending in the extension
// that says how to read it ("Handbook", a Google Doc, becomes "Handbook.docx").
export function importAs(file: DriveFile): { name: string } | { skip: Skip } {
  const ext = IMPORTABLE[file.mimeType];
  if (!ext) return { skip: "unsupported_type" };
  const limit = file.mimeType.startsWith("image/") ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (file.size !== null && file.size > limit) return { skip: "too_large" };
  const clean = file.name.replace(/[\p{Cc}/\\]/gu, "-").trim() || "Untitled";
  const named = clean.toLowerCase().endsWith(ext) ? clean : `${clean}${ext}`;
  return { name: named.length > 255 ? `${named.slice(0, 255 - ext.length)}${ext}` : named };
}

// What says the content changed. Drive's MD5 for uploaded files; a Google Doc, Sheets or Slides has none,
// so its modified time (which also moves on a rename, costing one extra download).
export const contentKeyOf = (file: DriveFile) => file.md5 ?? `modified:${file.modifiedTime}`;

export interface SyncPlan {
  fetch: { file: DriveFile; name: string; known: DriveFileRow | undefined }[];
  rename: { file: DriveFile; name: string; documentId: string }[];
  skip: { file: DriveFile; reason: Skip; documentId: string | null }[];
  remove: DriveFileRow[];
}

// Compares the folder as it is with what Atlas last took from it. Pure, so every case
// (new, changed, renamed, gone, left out) is tested without Google or a database.
export function planSync(listed: DriveFile[], known: DriveFileRow[]): SyncPlan {
  const byId = new Map(known.map((k) => [k.fileId, k]));
  const plan: SyncPlan = { fetch: [], rename: [], skip: [], remove: [] };
  for (const file of listed) {
    const k = byId.get(file.id);
    byId.delete(file.id);
    const verdict = importAs(file);
    if ("skip" in verdict) {
      if (k?.skipped !== verdict.skip || k.documentId) plan.skip.push({ file, reason: verdict.skip, documentId: k?.documentId ?? null });
      continue;
    }
    const unchanged = k && k.contentKey === contentKeyOf(file);
    if (unchanged && k.documentId) {
      if (k.name !== verdict.name) plan.rename.push({ file, name: verdict.name, documentId: k.documentId });
    } else if (unchanged && k.skipped === "duplicate") {
      // Same content as another document in the workspace: nothing to do until it changes.
    } else {
      plan.fetch.push({ file, name: verdict.name, known: k });
    }
  }
  plan.remove = [...byId.values()];
  return plan;
}

// Every file under the folder, through its subfolders, up to the limits. `truncated` says
// a limit was reached: the sync still runs on what it found, and says so.
export async function listTree(drive: GoogleDrive, token: string, folderId: string) {
  const files: DriveFile[] = [];
  const queue = [folderId];
  const seen = new Set(queue);
  let truncated = false;
  while (queue.length > 0) {
    const id = queue.shift()!;
    for await (const item of drive.children(token, id)) {
      if (item.mimeType === FOLDER_TYPE) {
        // A folder can appear in two places in Drive; read it once.
        if (seen.has(item.id)) continue;
        if (seen.size >= MAX_FOLDERS) truncated = true;
        else {
          seen.add(item.id);
          queue.push(item.id);
        }
      } else if (files.length >= MAX_FILES) {
        truncated = true;
      } else {
        files.push(item);
      }
    }
  }
  return { files, truncated };
}

export interface SyncDeps extends DocumentDeps {
  drive: GoogleDrive;
  secrets: SecretBox;
}

export interface SyncResult {
  added: number;
  updated: number;
  renamed: number;
  removed: number;
  skipped: number;
  error: string | null;
}

// One sync of one claimed connection. Never throws for something Google or a file did:
// the outcome is written to the connection for the settings page to show.
export async function syncConnection(deps: SyncDeps, connection: DriveConnection): Promise<SyncResult> {
  const { db, drive } = deps;
  const result: SyncResult = { added: 0, updated: 0, renamed: 0, removed: 0, skipped: 0, error: null };
  const log = logger.child({ connectionId: connection.id, workspaceId: connection.workspaceId });
  const stop = async (error: string, status?: DriveConnection["status"]) => {
    await finishSync(db, connection, { error, synced: false, ...(status ? { status } : {}) });
    return { ...result, error };
  };

  const workspace = await connectorStillAllowed(db, connection);
  if (!workspace) return stop("connector_not_allowed", "needs_reconnect");
  if (workspace.archivedAt) return stop("workspace_archived");
  const refreshToken = deps.secrets.open(connection.refreshToken, REFRESH_TOKEN_CONTEXT);
  if (!refreshToken || !connection.folderId) return stop("access_revoked", "needs_reconnect");

  let token: string;
  let listed: Awaited<ReturnType<typeof listTree>>;
  try {
    token = await drive.accessToken(refreshToken);
    listed = await listTree(drive, token, connection.folderId);
  } catch (err) {
    if (err instanceof GoogleAccessRevoked) return stop("access_revoked", "needs_reconnect");
    if (err instanceof DriveError) {
      log.warn({ err }, "Drive sync could not list the folder");
      return stop(err.code);
    }
    throw err;
  }

  const plan = planSync(listed.files, await listDriveFiles(db, connection.id));
  const userId = connection.connectedBy!;
  const removeDocument = async (id: string | null) => {
    if (!id) return;
    await deleteDocument(deps, workspace.id, id, null).catch((err: unknown) => {
      if (!(err instanceof NotFoundError)) throw err;
    });
  };
  let lastBeat = Date.now();
  const beat = async () => {
    if (Date.now() - lastBeat < HEARTBEAT_MS) return;
    lastBeat = Date.now();
    await heartbeat(db, connection.id);
  };
  const base = (file: DriveFile) => ({ connectionId: connection.id, fileId: file.id, mimeType: file.mimeType, sizeBytes: file.size });

  for (const gone of plan.remove) {
    await removeDocument(gone.documentId);
    await deleteDriveFile(db, connection.id, gone.fileId);
    result.removed += 1;
  }
  for (const { file, name, documentId } of plan.rename) {
    await db.update(documents).set({ name }).where(eq(documents.id, documentId));
    await saveDriveFile(db, { ...base(file), name, contentKey: contentKeyOf(file), documentId, skipped: null });
    result.renamed += 1;
  }
  for (const { file, reason, documentId } of plan.skip) {
    await removeDocument(documentId);
    await saveDriveFile(db, { ...base(file), name: file.name, contentKey: null, documentId: null, skipped: reason });
    result.skipped += 1;
  }
  for (const { file, name, known } of plan.fetch) {
    await beat();
    const outcome = await fetchOne(deps, { connectionId: connection.id, token, file, name, known, workspace, userId, removeDocument });
    if (outcome === "skipped") result.skipped += 1;
    else if (known?.documentId) result.updated += 1;
    else result.added += 1;
  }

  const error = listed.truncated ? "too_many_files" : null;
  await finishSync(db, connection, { error, synced: true });
  log.info({ ...result, error }, "Drive sync finished");
  return { ...result, error };
}

// Brings one new or changed file in. A changed file's new version goes in before the old
// one leaves, so search never has a gap; identical bytes (a Google Doc's modified time
// moved without an edit) only update the record.
async function fetchOne(
  deps: SyncDeps,
  args: {
    connectionId: string;
    token: string;
    file: DriveFile;
    name: string;
    known: DriveFileRow | undefined;
    workspace: NonNullable<Awaited<ReturnType<typeof connectorStillAllowed>>>;
    userId: string;
    removeDocument: (id: string | null) => Promise<void>;
  },
): Promise<"saved" | "skipped"> {
  const { db, drive } = deps;
  const { connectionId, token, file, name, known, workspace, userId, removeDocument } = args;
  const save = (values: { contentKey: string | null; documentId: string | null; skipped: DriveFileRow["skipped"] }) =>
    saveDriveFile(db, { connectionId, fileId: file.id, mimeType: file.mimeType, sizeBytes: file.size, name, ...values });

  let content: Buffer;
  try {
    content = await drive.download(token, file, MAX_FILE_BYTES);
  } catch (err) {
    if (err instanceof DriveError && err.code === "file_too_large") {
      await removeDocument(known?.documentId ?? null);
      await save({ contentKey: null, documentId: null, skipped: "too_large" });
      return "skipped";
    }
    if (err instanceof GoogleAccessRevoked) throw err;
    // Kept as it was (with the old document, if any), and tried again next sync.
    logger.warn({ err, fileId: file.id }, "Drive sync could not download a file");
    await save({ contentKey: known?.contentKey ?? null, documentId: known?.documentId ?? null, skipped: "download_failed" });
    return "skipped";
  }

  if (known?.documentId) {
    const [current] = await db.select({ checksum: documents.checksum }).from(documents).where(eq(documents.id, known.documentId));
    if (current?.checksum === createHash("sha256").update(content).digest("hex")) {
      await db.update(documents).set({ name }).where(eq(documents.id, known.documentId));
      await save({ contentKey: contentKeyOf(file), documentId: known.documentId, skipped: null });
      return "saved";
    }
  }

  try {
    const document = await uploadDocument(deps, workspace, userId, { name, content }, "google_drive");
    await save({ contentKey: contentKeyOf(file), documentId: document.id, skipped: null });
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    // The same bytes as another document here, or not really the type it claims.
    const skipped = err.code === "DOCUMENT_ALREADY_EXISTS" ? "duplicate" : "unsupported_type";
    await save({ contentKey: contentKeyOf(file), documentId: null, skipped });
    await removeDocument(known?.documentId ?? null);
    return "skipped";
  }
  await removeDocument(known?.documentId ?? null);
  return "saved";
}

