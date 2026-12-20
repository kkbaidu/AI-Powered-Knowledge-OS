"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError, type Api } from "@/lib/api";
import { relativeTime } from "@/lib/agentSteps";
import {
  connectionIsStale,
  fileCounts,
  returnErrorText,
  SKIP_LABEL,
  syncErrorText,
  type DriveConnection,
  type DriveReturn,
  type DriveState,
  type FolderPage,
} from "@/lib/drive";
import type { Workspace } from "@/lib/types";
import { AlertIcon, CheckIcon, ChevronRightIcon, FolderIcon, SyncIcon } from "./Icons";

const POLL_MS = 3_000;

// The Google Drive part of a workspace's settings (ADR-043): connect an account, pick a
// folder, then watch it sync. Only for people who may manage integrations.
export function DriveSection({
  api,
  base,
  workspace,
  returned,
}: {
  api: Api;
  base: string; // /organizations/:id/workspaces/:id
  workspace: Workspace;
  returned: DriveReturn | null; // just back from Google, for this workspace
}) {
  const path = `${base}/drive`;
  const [state, setState] = useState<DriveState | null>(null);
  // A cancel was the person's own choice: nothing to warn about.
  const [notice, setNotice] = useState<string | null>(
    returned?.error && returned.error !== "cancelled" ? returnErrorText(returned.error) : null,
  );
  const [connected, setConnected] = useState(Boolean(returned && !returned.error));
  const [choosing, setChoosing] = useState(false); // changing the folder of an active connection
  const [busy, setBusy] = useState<string | null>(null);
  const archived = Boolean(workspace.archivedAt);

  const fail = (err: unknown) => setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");
  const show = useCallback((connection: DriveConnection | null) => setState((s) => (s ? { ...s, connection } : s)), []);

  // After a refusal that means the page is out of date (connectionIsStale).
  const reload = useCallback(
    () =>
      api.json<DriveState>(path).then(
        (s) => {
          setState(s);
          setChoosing(false);
          setConnected(false);
        },
        (err: unknown) => setNotice(err instanceof ApiError ? err.message : "Could not reach the server."),
      ),
    [api, path],
  );

  // Loaded once, then again every few seconds while a sync runs, so the counts move.
  const syncing = state?.connection?.syncing ?? false;
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api
        .json<DriveState>(path)
        .then((s) => {
          if (cancelled) return;
          setState(s);
          if (s.connection?.syncing) timer = setTimeout(load, POLL_MS);
        })
        .catch((err) => !cancelled && fail(err));
    if (!state || syncing) void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `state` only decides the first load; polling follows `syncing`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, path, syncing]);

  async function act(what: string, run: () => Promise<void>) {
    if (busy) return;
    setBusy(what);
    setNotice(null);
    setConnected(false);
    try {
      await run();
    } catch (err) {
      if (connectionIsStale(err)) await reload();
      else fail(err);
    } finally {
      setBusy(null);
    }
  }

  // To Google and back: the API answers with Google's address for this attempt.
  const connect = () =>
    act("connect", async () => {
      const { url } = await api.json<{ url: string }>(`${path}/connect`, { method: "POST" });
      window.location.assign(url);
    });

  const choose = (folderId: string) =>
    act("folder", async () => {
      const { connection } = await api.json<{ connection: DriveConnection }>(`${path}/folder`, {
        method: "PUT",
        body: JSON.stringify({ folderId }),
      });
      setChoosing(false);
      show(connection);
    });

  const syncNow = () =>
    act("sync", async () => {
      const { connection } = await api.json<{ connection: DriveConnection }>(`${path}/sync`, { method: "POST" });
      show(connection);
    });

  const disconnect = (c: DriveConnection) => {
    const docs = c.files.synced === 1 ? "its document" : `its ${c.files.synced} documents`;
    const ask = c.files.synced > 0 ? `Disconnect Google Drive and remove ${docs} from ${workspace.name}?` : "Disconnect Google Drive?";
    if (!window.confirm(`${ask} The files stay in Drive.`)) return;
    void act("disconnect", async () => {
      await api.json(path, { method: "DELETE" });
      setChoosing(false);
      show(null);
    });
  };

  if (!state) return null;
  const c = state.connection;

  return (
    <section className="ws-section" aria-labelledby="ws-drive">
      <h2 id="ws-drive">Google Drive</h2>

      {!c && (
        <p>
          {state.available
            ? "Keep this workspace in step with a Drive folder: new and changed files are added within minutes, and files removed from the folder leave here too."
            : "Google Drive isn't set up on this server yet."}
        </p>
      )}
      {c?.status === "choosing_folder" && (
        <p>
          Connected as <b>{c.googleEmail}</b>. Choose the folder to sync: its files, and those in folders inside it, are added here.
        </p>
      )}
      {c && c.status !== "choosing_folder" && (
        <p>
          {c.status === "needs_reconnect" ? "Was syncing" : "Syncing"} <b>{c.folder?.name ?? "a folder"}</b> from <b>{c.googleEmail}</b>.
          Synced documents change in Drive, not here.
        </p>
      )}

      {connected && c?.status !== "choosing_folder" && (
        <p className="ws-saved" role="status">
          <CheckIcon />
          Google Drive connected
        </p>
      )}
      {notice && (
        <div className="notice" role="alert">
          <AlertIcon />
          <span>{notice}</span>
        </div>
      )}
      {c?.lastError && !notice && (
        <div className="notice" role="alert">
          <AlertIcon />
          <span>{syncErrorText(c.lastError)}</span>
        </div>
      )}

      {c?.status === "active" && !choosing && <SyncFacts connection={c} />}

      {c && (c.status === "choosing_folder" || choosing) && state.available && (
        <FolderPicker api={api} path={path} busy={busy !== null} onChoose={choose} onStale={reload}>
          {choosing ? (
            <button type="button" className="btn btn-quiet" onClick={() => setChoosing(false)} disabled={busy !== null}>
              Cancel
            </button>
          ) : (
            <button type="button" className="btn btn-quiet btn-danger" onClick={() => disconnect(c)} disabled={busy !== null}>
              {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
            </button>
          )}
        </FolderPicker>
      )}

      {state.available && !archived && !choosing && c?.status !== "choosing_folder" && (
        <div className="form-actions">
          {!c && (
            <button type="button" className="btn btn-secondary" onClick={connect} disabled={busy !== null}>
              {busy === "connect" ? "Opening Google…" : "Connect Google Drive"}
            </button>
          )}
          {c?.status === "needs_reconnect" && (
            <button type="button" className="btn btn-secondary" onClick={connect} disabled={busy !== null}>
              {busy === "connect" ? "Opening Google…" : "Connect again"}
            </button>
          )}
          {c?.status === "active" && (
            <>
              <button type="button" className="btn btn-secondary" onClick={syncNow} disabled={busy !== null || c.syncing}>
                <SyncIcon />
                {c.syncing ? "Syncing…" : "Sync now"}
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => setChoosing(true)} disabled={busy !== null}>
                Change folder
              </button>
            </>
          )}
          {c && (
            <button type="button" className="btn btn-quiet btn-danger" onClick={() => disconnect(c)} disabled={busy !== null}>
              {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function SyncFacts({ connection: c }: { connection: DriveConnection }) {
  const when = c.lastSyncedAt ? relativeTime(c.lastSyncedAt) : null;
  return (
    <div className="drive-facts">
      <p role="status">
        {fileCounts(c.files)}
        {" · "}
        {c.syncing ? (
          "Syncing now"
        ) : when ? (
          <time dateTime={c.lastSyncedAt!} title={new Date(c.lastSyncedAt!).toLocaleString()}>
            Synced {when === "just now" ? when : `${when} ago`}
          </time>
        ) : (
          "Not synced yet"
        )}
      </p>
      {c.files.skippedFiles.length > 0 && (
        <details className="drive-skipped">
          <summary>What was left out</summary>
          <ul>
            {c.files.skippedFiles.map((f, i) => (
              <li key={`${f.name}-${i}`}>
                <b title={f.name}>{f.name}</b>
                <span>{SKIP_LABEL[f.reason]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

// A folder at a time, with the way back up above it.
function FolderPicker({
  api,
  path,
  busy,
  onChoose,
  onStale,
  children,
}: {
  api: Api;
  path: string;
  busy: boolean;
  onChoose: (folderId: string) => void;
  onStale: () => void; // the connection changed under the page
  children: ReactNode; // the way out: cancel, or disconnect
}) {
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([{ id: "root", name: "My Drive" }]);
  // What was loaded, and for which folder: a page for another folder is stale.
  const [loaded, setLoaded] = useState<{ id: string; page: FolderPage | null; problem: string | null } | null>(null);
  const here = trail[trail.length - 1]!;
  const page = loaded?.id === here.id ? loaded.page : null;
  const problem = loaded?.id === here.id ? loaded.problem : null;

  useEffect(() => {
    let cancelled = false;
    const query = here.id === "root" ? "" : `?parent=${encodeURIComponent(here.id)}`;
    api
      .json<FolderPage>(`${path}/folders${query}`)
      .then((p) => !cancelled && setLoaded({ id: here.id, page: p, problem: null }))
      .catch((err) => {
        if (cancelled) return;
        if (connectionIsStale(err)) return onStale();
        setLoaded({ id: here.id, page: null, problem: err instanceof ApiError ? err.message : "Could not reach the server." });
      });
    return () => {
      cancelled = true;
    };
  }, [api, path, here.id, onStale]);

  const open = (folder: { id: string; name: string }, fromTop = false) =>
    setTrail((t) => (fromTop ? [t[0]!, folder] : [...t, folder]));

  return (
    <div className="drive-picker">
      <nav className="drive-trail" aria-label="Folder path">
        {trail.map((f, i) => (
          <span key={f.id}>
            {i > 0 && <ChevronRightIcon size={14} />}
            {i < trail.length - 1 ? (
              <button type="button" className="text-link quiet" onClick={() => setTrail((t) => t.slice(0, i + 1))}>
                {f.name}
              </button>
            ) : (
              <b aria-current="location">{f.name}</b>
            )}
          </span>
        ))}
      </nav>

      {problem && (
        <div className="notice" role="alert">
          <AlertIcon />
          <span>{problem}</span>
        </div>
      )}
      {page && (
        <ul className="drive-folders" aria-label={`Folders in ${here.name}`}>
          {page.folders.map((f) => (
            <li key={f.id}>
              <button type="button" onClick={() => open(f)}>
                <FolderIcon />
                <span>{f.name}</span>
                <ChevronRightIcon size={14} />
              </button>
            </li>
          ))}
          {page.sharedDrives.map((d) => (
            <li key={d.id}>
              <button type="button" onClick={() => open(d, true)}>
                <FolderIcon />
                <span>
                  {d.name} <small>Shared drive</small>
                </span>
                <ChevronRightIcon size={14} />
              </button>
            </li>
          ))}
          {page.folders.length === 0 && page.sharedDrives.length === 0 && <li className="drive-empty">No folders inside.</li>}
        </ul>
      )}
      {!page && !problem && <p className="drive-empty" aria-busy="true">Loading folders…</p>}

      <div className="form-actions">
        {/* A folder, never all of My Drive: syncing is for what the team should read. */}
        {here.id !== "root" && (
          <button type="button" className="btn btn-primary" onClick={() => onChoose(here.id)} disabled={busy || !page}>
            Sync “{here.name}”
          </button>
        )}
        {children}
      </div>
    </div>
  );
}
