"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { ApiError, type Api } from "@/lib/api";
import { relativeTime } from "@/lib/agentSteps";
import { ACCEPT, failureText, fileKind, fileProblem, formatSize, inProgress, STATUS_LABEL } from "@/lib/documents";
import type { AtlasDocument, Organization, Workspace } from "@/lib/types";
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  DocumentIcon,
  DownloadIcon,
  FolderIcon,
  LockIcon,
  MenuIcon,
  NoteIcon,
  PlusIcon,
  TrashIcon,
  UploadIcon,
  WaitingIcon,
} from "./Icons";

type Screen = { kind: "none" } | { kind: "workspace"; workspaceId: string } | { kind: "new" };

// A file on its way up, or one that was refused before or during the upload.
interface Upload {
  key: string;
  name: string;
  problem: string | null; // null: still uploading
}

const POLL_MS = 3_000;
// 20 MB at a slow 1 Mbit/s takes under 3 minutes; a request still open after 5 is stuck.
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

// Everything the Documents view knows, kept by ChatApp so the sidebar and the main column
// read the same state, as for agents.
export function useDocuments(api: Api, org: Organization | null) {
  const [loaded, setLoaded] = useState(false);
  const [allowed, setAllowed] = useState({ create: false, upload: false, remove: false });
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [screen, setScreen] = useState<Screen>({ kind: "none" });
  const [documents, setDocuments] = useState<AtlasDocument[] | null>(null); // null: loading
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const base = org ? `/organizations/${org.id}/workspaces` : null;
  const workspaceId = screen.kind === "workspace" ? screen.workspaceId : null;
  const docsPath = base && workspaceId ? `${base}/${workspaceId}/documents` : null;

  const load = useCallback(async () => {
    if (!org || !base) return;
    const [{ permissions }, { workspaces: list }] = await Promise.all([
      api.json<{ permissions: string[] }>(`/organizations/${org.id}`),
      api.json<{ workspaces: Workspace[] }>(base),
    ]);
    setAllowed({
      create: permissions.includes("workspace.create"),
      upload: permissions.includes("document.create"),
      remove: permissions.includes("document.delete"),
    });
    setWorkspaces(list);
    const first = list.find((w) => !w.archivedAt) ?? list[0];
    setScreen((s) => (s.kind === "none" && first ? { kind: "workspace", workspaceId: first.id } : s));
    setLoaded(true);
  }, [api, org, base]);

  // A workspace's documents when its page opens. Processing happens in the background
  // (ADR-011), so while any document is still waiting or processing, look again shortly.
  useEffect(() => {
    if (!docsPath) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    api
      .json<{ documents: AtlasDocument[] }>(docsPath)
      .then(({ documents: list }) => {
        if (cancelled) return;
        setDocuments(list);
        if (list.some(inProgress)) timer = setTimeout(() => setRefresh((n) => n + 1), POLL_MS);
      })
      .catch(() => !cancelled && setDocuments([]));
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, docsPath, refresh]);

  function fail(err: unknown) {
    setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");
  }

  // Every move clears what belonged to the last screen: its message and its upload rows.
  function go(next: Screen) {
    setNotice(null);
    setUploads([]);
    setScreen(next);
  }

  function openWorkspace(id: string) {
    if (uploads.some((u) => u.problem === null)) return; // an upload is on its way
    if (id !== workspaceId) setDocuments(null);
    go({ kind: "workspace", workspaceId: id });
  }

  // One file at a time: the API holds each in memory (up to 20 MB) while it checks it.
  async function upload(files: File[]) {
    if (!docsPath) return;
    setNotice(null);
    const queue = files.map((file, i) => ({ file, key: `${Date.now()}-${i}-${file.name}`, problem: fileProblem(file) }));
    setUploads((list) => [...list.filter((u) => u.problem === null), ...queue.map(({ key, file, problem }) => ({ key, name: file.name, problem }))]);
    for (const { file, key, problem } of queue) {
      if (problem) continue;
      let failure: string | null = null;
      try {
        const res = await api.request(docsPath, {
          method: "POST",
          body: file,
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
          headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
          failure = res.status === 413 ? "Files can be up to 20 MB." : (body?.error?.message ?? "The file could not be added.");
        }
      } catch (err) {
        failure = err instanceof DOMException && err.name === "TimeoutError" ? "The upload took too long. Try again." : "Could not reach the server.";
      }
      setUploads((list) => (failure ? list.map((u) => (u.key === key ? { ...u, problem: failure } : u)) : list.filter((u) => u.key !== key)));
      if (!failure) setRefresh((n) => n + 1); // shows it, and starts watching it process
    }
  }

  async function download(doc: AtlasDocument) {
    if (!docsPath) return;
    // A link cannot carry the access token, so fetch the file and hand it to the browser.
    const res = await api.request(`${docsPath}/${doc.id}/content`).catch(() => null);
    if (!res?.ok) return setNotice("The file could not be downloaded.");
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: doc.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  async function remove(doc: AtlasDocument) {
    if (!docsPath) return;
    if (!window.confirm(`Delete "${doc.name}"? Chat and agents will stop finding it. This cannot be undone.`)) return;
    try {
      await api.json(`${docsPath}/${doc.id}`, { method: "DELETE" });
      setDocuments((list) => list?.filter((d) => d.id !== doc.id) ?? list);
    } catch (err) {
      fail(err);
    }
  }

  async function createWorkspace(name: string, visibility: Workspace["visibility"]): Promise<boolean> {
    if (!base) return false;
    setNotice(null);
    try {
      const { workspace } = await api.json<{ workspace: Workspace }>(base, { method: "POST", body: JSON.stringify({ name, visibility }) });
      setWorkspaces((list) => [...list, workspace].sort((a, b) => a.name.localeCompare(b.name)));
      setDocuments([]);
      go({ kind: "workspace", workspaceId: workspace.id });
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  return {
    loaded,
    load,
    allowed,
    workspaces,
    workspace: workspaces.find((w) => w.id === workspaceId) ?? null,
    screen,
    startNew: () => go({ kind: "new" }),
    documents,
    uploads,
    uploading: uploads.some((u) => u.problem === null),
    dismissUpload: (key: string) => setUploads((list) => list.filter((u) => u.key !== key)),
    notice,
    openWorkspace,
    upload,
    download,
    remove,
    createWorkspace,
    // Back to the first workspace, or the empty page when there is none.
    cancelNew: () => {
      const first = workspaces.find((w) => !w.archivedAt) ?? workspaces[0];
      go(first ? { kind: "workspace", workspaceId: first.id } : { kind: "none" });
    },
  };
}

export type DocumentsState = ReturnType<typeof useDocuments>;

/* ───────────── Sidebar ───────────── */

export function WorkspaceList({ state, onPicked }: { state: DocumentsState; onPicked: () => void }) {
  const { workspaces, workspace, allowed, loaded, uploading } = state;
  const active = workspaces.filter((w) => !w.archivedAt);
  const archived = workspaces.filter((w) => w.archivedAt);
  const item = (w: Workspace) => (
    <li key={w.id} className={w.id === workspace?.id ? "convo active" : "convo"}>
      <button
        type="button"
        className="open with-icon"
        onClick={() => {
          state.openWorkspace(w.id);
          onPicked();
        }}
        disabled={uploading}
        aria-current={w.id === workspace?.id ? "page" : undefined}
        title={w.name}
      >
        {w.visibility === "private" ? <LockIcon size={14} /> : <FolderIcon size={14} />}
        <span>{w.name}</span>
        {w.visibility === "private" && <span className="sr-only">(private)</span>}
      </button>
    </li>
  );
  return (
    <>
      {allowed.create && (
        <div className="rail-new">
          <button
            type="button"
            onClick={() => {
              state.startNew();
              onPicked();
            }}
            disabled={uploading}
          >
            <PlusIcon />
            New workspace
          </button>
        </div>
      )}
      <div className="history">
        {loaded && workspaces.length === 0 && <p className="none">No workspaces yet.</p>}
        {active.length > 0 && (
          <section className="group" aria-labelledby="g-workspaces">
            <h2 id="g-workspaces">Workspaces</h2>
            <ul>{active.map(item)}</ul>
          </section>
        )}
        {archived.length > 0 && (
          <section className="group" aria-labelledby="g-archived">
            <h2 id="g-archived">Archived</h2>
            <ul>{archived.map(item)}</ul>
          </section>
        )}
      </div>
    </>
  );
}

/* ───────────── Main column ───────────── */

export function DocumentsMain({ state, org, onOpenNav }: { state: DocumentsState; org: Organization; onOpenNav: () => void }) {
  const { screen, workspace, loaded, allowed } = state;
  const bar = (title: ReactNode, actions?: ReactNode) => (
    <header className="chat-bar">
      <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show workspaces">
        <MenuIcon />
      </button>
      <h1 className="title">{title}</h1>
      {actions}
    </header>
  );

  if (!loaded) return <main className="chat">{bar("Documents")}</main>;

  if (screen.kind === "new") {
    return (
      <main className="chat">
        {bar("New workspace")}
        <WorkspaceForm state={state} org={org} />
      </main>
    );
  }

  if (workspace) return <WorkspacePage key={workspace.id} state={state} org={org} workspace={workspace} bar={bar} />;

  return (
    <main className="chat is-empty">
      {bar("Documents")}
      <div className="welcome agents-welcome">
        <h1>
          Documents are what Atlas knows <span>and what it cites.</span>
        </h1>
        <p>
          Files live in workspaces. Everything in a workspace you can see is searched when you ask a question, and read by agents that work
          there.
        </p>
        {allowed.create ? (
          <button type="button" className="btn btn-primary" onClick={() => state.startNew()}>
            <PlusIcon />
            Make a workspace
          </button>
        ) : (
          <p className="fine">There are no workspaces you can see in {org.name} yet.</p>
        )}
      </div>
    </main>
  );
}

function WorkspacePage({
  state,
  org,
  workspace,
  bar,
}: {
  state: DocumentsState;
  org: Organization;
  workspace: Workspace;
  bar: (title: ReactNode, actions?: ReactNode) => ReactNode;
}) {
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const depth = useRef(0); // dragenter/leave fire for every child; count them
  const { documents, uploads } = state;
  const canUpload = state.allowed.upload && !workspace.archivedAt;

  const choose = () => input.current?.click();
  const take = (files: FileList | null) => files && files.length > 0 && void state.upload(Array.from(files));
  const drag = canUpload
    ? {
        onDragEnter: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          depth.current += 1;
          setDragging(true);
        },
        onDragOver: (e: DragEvent) => e.dataTransfer.types.includes("Files") && e.preventDefault(),
        onDragLeave: () => {
          depth.current = Math.max(0, depth.current - 1);
          if (depth.current === 0) setDragging(false);
        },
        onDrop: (e: DragEvent) => {
          e.preventDefault();
          depth.current = 0;
          setDragging(false);
          take(e.dataTransfer.files);
        },
      }
    : {};

  const who = workspace.visibility === "private" ? "Private: only members added to it" : `Everyone in ${org.name}`;
  const count = documents ? `${documents.length} ${documents.length === 1 ? "document" : "documents"}` : null;

  return (
    <main className={dragging ? "chat docs dragging" : "chat docs"} {...drag}>
      {bar(
        workspace.name,
        canUpload && (
          <button type="button" className="btn btn-quiet" onClick={choose}>
            <UploadIcon />
            Add files
          </button>
        ),
      )}
      <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => (take(e.target.files), (e.target.value = ""))} />
      <div className="thread docs-page">
        <p className="docs-meta">
          {workspace.visibility === "private" ? <LockIcon size={14} /> : <FolderIcon size={14} />}
          <span>{who}</span>
          {count && (
            <>
              <span aria-hidden="true">·</span>
              <span>{count}</span>
            </>
          )}
          {workspace.archivedAt && (
            <>
              <span aria-hidden="true">·</span>
              <span>Archived: nothing can be added</span>
            </>
          )}
        </p>

        {state.notice && (
          <div className="notice" role="alert">
            <AlertIcon />
            <span>{state.notice}</span>
          </div>
        )}

        {canUpload && (
          <button type="button" className="dropzone" onClick={choose}>
            <UploadIcon size={18} />
            <span>
              <b className="on-mouse">Drop files here, or choose them</b>
              <b className="on-touch">Choose files to add</b>
              <span>PDF, Word, text or Markdown, up to 20 MB each</span>
            </span>
          </button>
        )}

        {uploads.length > 0 && (
          <ul className="doc-list uploads" aria-label="Uploads">
            {uploads.map((u) => (
              <li key={u.key} className={u.problem ? "doc-row is-failed" : "doc-row is-uploading"}>
                <span className="doc-name">
                  <DocumentIcon size={16} />
                  <span>
                    <b>{u.name}</b>
                    {u.problem && <span className="doc-why">{u.problem}</span>}
                  </span>
                </span>
                <span className="doc-status">
                  {u.problem ? (
                    <>
                      <AlertIcon />
                      Not added
                    </>
                  ) : (
                    <>
                      <WaitingIcon />
                      Uploading
                    </>
                  )}
                </span>
                <span className="doc-actions">
                  {u.problem && (
                    <button type="button" className="icon-btn" onClick={() => state.dismissUpload(u.key)} aria-label={`Dismiss ${u.name}`}>
                      <CloseIcon />
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}

        {documents === null ? null : documents.length === 0 ? (
          uploads.length === 0 && (
            <p className="docs-none">
              {canUpload ? "Nothing here yet. Files you add are read, split into passages and searchable within a minute." : "Nothing here yet."}
            </p>
          )
        ) : (
          <ul className="doc-list" aria-label="Documents">
            {documents.map((d) => (
              <DocumentRow key={d.id} doc={d} canDelete={state.allowed.remove} state={state} />
            ))}
          </ul>
        )}
      </div>
      {dragging && (
        <div className="drop-veil" aria-hidden="true">
          <UploadIcon size={22} />
          Drop to add to {workspace.name}
        </div>
      )}
    </main>
  );
}

function DocumentRow({ doc, canDelete, state }: { doc: AtlasDocument; canDelete: boolean; state: DocumentsState }) {
  const icon =
    doc.status === "ready" ? <CheckIcon /> : doc.status === "failed" ? <AlertIcon /> : <WaitingIcon />;
  return (
    <li className={`doc-row is-${doc.status}`}>
      <span className="doc-name">
        {doc.origin === "agent" ? <NoteIcon /> : <DocumentIcon size={16} />}
        <span>
          <b title={doc.name}>{doc.name}</b>
          <span className="doc-facts">
            {doc.origin === "agent" && <span className="run-auto">Agent note</span>}
            {fileKind(doc.mimeType)} · {formatSize(doc.sizeBytes)} · <time dateTime={doc.createdAt}>{relativeTime(doc.createdAt)}</time>
          </span>
          {doc.status === "failed" && <span className="doc-why">{failureText(doc.failureReason)}</span>}
        </span>
      </span>
      <span className="doc-status">
        {icon}
        {STATUS_LABEL[doc.status]}
      </span>
      <span className="doc-actions">
        <button type="button" className="icon-btn" onClick={() => state.download(doc)} aria-label={`Download ${doc.name}`} title="Download">
          <DownloadIcon />
        </button>
        {canDelete && (
          <button type="button" className="icon-btn danger" onClick={() => state.remove(doc)} aria-label={`Delete ${doc.name}`} title="Delete">
            <TrashIcon />
          </button>
        )}
      </span>
    </li>
  );
}

function WorkspaceForm({ state, org }: { state: DocumentsState; org: Organization }) {
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<Workspace["visibility"]>("organization");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    await state.createWorkspace(name.trim(), visibility);
    setBusy(false);
  }

  return (
    <div className="thread">
      <form className="agent-form" onSubmit={submit}>
        {state.notice && (
          <div className="notice" role="alert">
            <AlertIcon />
            <span>{state.notice}</span>
          </div>
        )}
        <label className="form-row">
          Name
          <input className="field" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Engineering" autoFocus />
        </label>
        <fieldset className="tools">
          <legend className="form-row">Who can see it</legend>
          <label className="tool-option">
            <input type="radio" name="visibility" checked={visibility === "organization"} onChange={() => setVisibility("organization")} />
            <span>
              <b>Everyone in {org.name}</b>
              <span>Every member can search and read its documents.</span>
            </span>
          </label>
          <label className="tool-option">
            <input type="radio" name="visibility" checked={visibility === "private"} onChange={() => setVisibility("private")} />
            <span>
              <b>Private</b>
              <span>Only you and members added to it, plus people who manage workspaces (owners and admins).</span>
            </span>
          </label>
        </fieldset>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>
            Make workspace
          </button>
          <button type="button" className="btn btn-quiet" onClick={state.cancelNew} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
