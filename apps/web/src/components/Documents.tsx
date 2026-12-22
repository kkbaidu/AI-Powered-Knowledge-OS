"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { ApiError, type Api } from "@/lib/api";
import { relativeTime } from "@/lib/agentSteps";
import { ACCEPT, LAYOUT_KEY, readLayout, type DocumentsLayout, failureText, fileKind, fileProblem, formatSize, inProgress, openBlocker, openFailure, STATUS_LABEL, toReadAgain, type OpenFailure } from "@/lib/documents";
import type { DriveReturn } from "@/lib/drive";
import type { OpenedSource } from "@/lib/sourceView";
import type { AtlasDocument, Organization, OrgMember, Person, Workspace } from "@/lib/types";
import { DatesPage } from "./Dates";
import { DocumentView } from "./DocumentView";
import { DriveSection } from "./DriveSection";
import {
  AlertIcon,
  BackIcon,
  CheckIcon,
  CloseIcon,
  DocumentIcon,
  DownloadIcon,
  FolderIcon,
  GridIcon,
  ListIcon,
  LockIcon,
  MenuIcon,
  NoteIcon,
  CalendarIcon,
  PlusIcon,
  SlidersIcon,
  TrashIcon,
  UploadIcon,
  WaitingIcon,
} from "./Icons";

type Screen =
  | { kind: "none" }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "settings"; workspaceId: string }
  | { kind: "dates"; workspaceId: string; document: AtlasDocument } // dates read from one document (ADR-057)
  | { kind: "document"; workspaceId: string; document: AtlasDocument } // the document itself, in the viewer (ADR-073)
  | { kind: "new" };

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
  const [allowed, setAllowed] = useState({ create: false, upload: false, remove: false, manage: false, integrations: false, dates: false });
  const [driveBack, setDriveBack] = useState<DriveReturn | null>(null); // just back from Google
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [screen, setScreen] = useState<Screen>({ kind: "none" });
  const [documents, setDocuments] = useState<AtlasDocument[] | null>(null); // null: loading
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const base = org ? `/organizations/${org.id}/workspaces` : null;
  const workspaceId =
    screen.kind === "workspace" || screen.kind === "settings" || screen.kind === "dates" || screen.kind === "document" ? screen.workspaceId : null;
  const docsPath = base && workspaceId && screen.kind === "workspace" ? `${base}/${workspaceId}/documents` : null;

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
      manage: permissions.includes("workspace.manage"),
      integrations: permissions.includes("integration.manage"),
      dates: permissions.includes("ai.chat"), // reading dates is a call to the model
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
          const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
          // An image over its own limit comes back as FILE_TOO_LARGE, with the limit in the message.
          failure =
            body?.error?.code === "FILE_TOO_LARGE"
              ? (body.error.message ?? "Images can be up to 14 MB.")
              : res.status === 413
                ? "Files can be up to 20 MB."
                : (body?.error?.message ?? "The file could not be added.");
        }
      } catch (err) {
        failure = err instanceof DOMException && err.name === "TimeoutError" ? "The upload took too long. Try again." : "Could not reach the server.";
      }
      setUploads((list) => (failure ? list.map((u) => (u.key === key ? { ...u, problem: failure } : u)) : list.filter((u) => u.key !== key)));
      if (!failure) setRefresh((n) => n + 1); // shows it, and starts watching it process
    }
  }

  // From the list, or from the document open in the viewer.
  async function download(doc: AtlasDocument) {
    if (!base || !workspaceId) return;
    // A link cannot carry the access token, so fetch the file and hand it to the browser.
    const res = await api.request(`${base}/${workspaceId}/documents/${doc.id}/content`).catch(() => null);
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

  // With no document: every one in the workspace that would come out better (ADR-064).
  async function readAgain(doc?: AtlasDocument) {
    if (!docsPath) return;
    setNotice(null);
    try {
      await api.json(`${docsPath}${doc ? `/${doc.id}` : ""}/reprocess`, { method: "POST" });
      setRefresh((n) => n + 1); // shows them on their way, and starts watching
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

  // Name, visibility or archived. The list is re-sorted, since the name may have changed.
  async function changeWorkspace(id: string, fields: { name?: string; visibility?: Workspace["visibility"]; archived?: boolean }) {
    if (!base) return false;
    setNotice(null);
    try {
      const { workspace } = await api.json<{ workspace: Workspace }>(`${base}/${id}`, { method: "PATCH", body: JSON.stringify(fields) });
      setWorkspaces((list) => list.map((w) => (w.id === id ? workspace : w)).sort((a, b) => a.name.localeCompare(b.name)));
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  // Who is in the workspace, and who in the organization could be added.
  async function loadPeople(id: string) {
    if (!base || !org) return null;
    try {
      const [{ members }, { members: everyone }] = await Promise.all([
        api.json<{ members: Person[] }>(`${base}/${id}/members`),
        api.json<{ members: OrgMember[] }>(`/organizations/${org.id}/members`),
      ]);
      return { members, everyone: everyone.filter((m) => m.status === "active") };
    } catch (err) {
      fail(err);
      return null;
    }
  }

  async function setMember(id: string, userId: string, member: boolean) {
    if (!base) return false;
    setNotice(null);
    try {
      await api.json(`${base}/${id}/members/${userId}`, { method: member ? "PUT" : "DELETE" });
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
    openSettings: (id: string) => go({ kind: "settings", workspaceId: id }),
    // Back from connecting Google Drive: that workspace's settings, with how it went.
    returnFromDrive: (back: DriveReturn) => {
      setDriveBack(back);
      if (back.workspaceId) go({ kind: "settings", workspaceId: back.workspaceId });
    },
    driveBack,
    api,
    closeSettings: (id: string) => {
      setDocuments(null);
      go({ kind: "workspace", workspaceId: id });
    },
    openDates: (workspaceId: string, document: AtlasDocument) => go({ kind: "dates", workspaceId, document }),
    // Back from connecting Google Calendar (ADR-058): the dates the person was adding.
    returnToDates: async (workspaceId: string, documentId: string) => {
      if (!base) return;
      const { document } = await api.json<{ document: AtlasDocument }>(`${base}/${workspaceId}/documents/${documentId}`);
      go({ kind: "dates", workspaceId, document });
    },
    datesPath: (workspaceId: string, documentId: string) => `${base}/${workspaceId}/documents/${documentId}/dates`,
    // Not while a file is on its way up: its row would be lost from the list (as for Settings).
    openDocument: (workspaceId: string, document: AtlasDocument) => {
      if (!uploads.some((u) => u.problem === null)) go({ kind: "document", workspaceId, document });
    },
    // Back to the list as it was: it's fetched again, but not emptied meanwhile.
    closeDocument: (workspaceId: string) => go({ kind: "workspace", workspaceId }),
    passagesPath: (workspaceId: string, documentId: string) => `${base}/${workspaceId}/documents/${documentId}/passages`,
    changeWorkspace,
    loadPeople,
    setMember,
    documents,
    uploads,
    uploading: uploads.some((u) => u.problem === null),
    dismissUpload: (key: string) => setUploads((list) => list.filter((u) => u.key !== key)),
    notice,
    openWorkspace,
    upload,
    download,
    remove,
    readAgain,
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

  if (workspace && screen.kind === "settings") {
    return (
      <main className="chat docs">
        <header className="chat-bar">
          <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show workspaces">
            <MenuIcon />
          </button>
          <button type="button" className="icon-btn back" onClick={() => state.closeSettings(workspace.id)} aria-label={`Back to ${workspace.name}`}>
            <BackIcon />
          </button>
          <h1 className="title">{workspace.name} settings</h1>
        </header>
        <WorkspaceSettings key={workspace.id} state={state} org={org} workspace={workspace} />
      </main>
    );
  }

  if (workspace && screen.kind === "dates") {
    return (
      <main className="chat docs">
        <header className="chat-bar">
          <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show workspaces">
            <MenuIcon />
          </button>
          <button type="button" className="icon-btn back" onClick={() => state.closeSettings(workspace.id)} aria-label={`Back to ${workspace.name}`}>
            <BackIcon />
          </button>
          <h1 className="title">Dates in {screen.document.name}</h1>
        </header>
        <DatesPage key={screen.document.id} api={state.api} path={state.datesPath(workspace.id, screen.document.id)} document={screen.document} />
      </main>
    );
  }

  if (workspace && screen.kind === "document") {
    return <DocumentPage key={screen.document.id} state={state} orgId={org.id} workspace={workspace} document={screen.document} onOpenNav={onOpenNav} />;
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
  const [layout, setLayout] = useState<DocumentsLayout>(storedLayout);
  const input = useRef<HTMLInputElement | null>(null);
  const depth = useRef(0); // dragenter/leave fire for every child; count them
  const { documents, uploads } = state;
  const canUpload = state.allowed.upload && !workspace.archivedAt;
  const canDelete = state.allowed.remove && !workspace.archivedAt;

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

  const improvable = canUpload && documents ? toReadAgain(documents) : 0;
  const who = workspace.visibility === "private" ? "Private: only members added to it" : `Everyone in ${org.name}`;
  const count = documents ? `${documents.length} ${documents.length === 1 ? "document" : "documents"}` : null;

  return (
    <main className={dragging ? "chat docs dragging" : "chat docs"} {...drag}>
      {bar(
        workspace.name,
        <>
          {canUpload && (
            <button type="button" className="btn btn-quiet" onClick={choose}>
              <UploadIcon />
              Add files
            </button>
          )}
          {state.allowed.manage && (
            <button type="button" className="btn btn-quiet" onClick={() => state.openSettings(workspace.id)} disabled={state.uploading}>
              <SlidersIcon />
              Settings
            </button>
          )}
        </>,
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
              <span>Archived: nothing can be added or removed</span>
            </>
          )}
          {/* Beside the count, over the files it arranges. */}
          {documents && documents.length > 0 && <LayoutSwitch layout={layout} onChange={(next) => (setLayout(next), storeLayout(next))} />}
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
              <span>PDF, Word, PowerPoint, Excel, CSV, text or Markdown up to 20 MB, and images up to 14 MB</span>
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

        {improvable > 0 && (
          <div className="docs-update">
            <p>
              <b>{improvable === 1 ? "1 document can be read better now." : `${improvable} documents can be read better now.`}</b> Atlas has improved since it read{" "}
              {improvable === 1 ? "it" : "them"}. {improvable === 1 ? "It stays" : "They stay"} searchable meanwhile.
            </p>
            <ReadAgainButton onClick={() => state.readAgain()} />
          </div>
        )}

        {documents === null ? null : documents.length === 0 ? (
          uploads.length === 0 && (
            <p className="docs-none">
              {canUpload ? "Nothing here yet. Files you add are read, split into passages and searchable within a minute." : "Nothing here yet."}
            </p>
          )
        ) : (
          <ul className={layout === "grid" ? "doc-grid" : "doc-list"} aria-label="Documents">
            {documents.map((d) => (
              <DocumentItem key={d.id} layout={layout} doc={d} canDelete={canDelete} canRetry={canUpload} state={state} workspaceId={workspace.id} />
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

// The layout is this browser's preference (ADR-074). The app renders only in the browser once
// signed in, so reading storage while rendering the page matches what the server sent.
function storedLayout(): DocumentsLayout {
  try {
    return readLayout(localStorage.getItem(LAYOUT_KEY));
  } catch {
    return "list"; // storage refused (private mode)
  }
}

function storeLayout(layout: DocumentsLayout) {
  try {
    localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    // Storage refused: the choice holds until the page closes.
  }
}

// Two icon buttons, the pressed one raised, as the view switch at the top of the rail.
function LayoutSwitch({ layout, onChange }: { layout: DocumentsLayout; onChange: (layout: DocumentsLayout) => void }) {
  const options = [
    { value: "list", label: "Show as a list", icon: <ListIcon /> },
    { value: "grid", label: "Show as a grid", icon: <GridIcon /> },
  ] as const;
  return (
    <span className="layout-switch" role="group" aria-label="Layout">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={layout === o.value ? "active" : undefined}
          aria-pressed={layout === o.value}
          aria-label={o.label}
          title={o.label}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
        </button>
      ))}
    </span>
  );
}

// Off while the request is out, so a second click doesn't ask twice.
function ReadAgainButton({ onClick, label = "Read again", className = "btn btn-secondary" }: { onClick: () => Promise<void>; label?: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className={className} disabled={busy} onClick={() => (setBusy(true), void onClick().finally(() => setBusy(false)))}>
      {label}
    </button>
  );
}

type ItemProps = { doc: AtlasDocument; canDelete: boolean; canRetry: boolean; state: DocumentsState; workspaceId: string };

// One document, as a row in the list or a tile in the grid (ADR-074). Both show the same facts
// and the same actions; only the arrangement differs.
function DocumentItem({ layout, ...item }: ItemProps & { layout: DocumentsLayout }) {
  return layout === "grid" ? <DocumentTile {...item} /> : <DocumentRow {...item} />;
}

const itemState = (doc: AtlasDocument) => (doc.rereading ? "processing" : doc.status);

// The name opens the document, as in a file manager (ADR-073); one that isn't ready can't be.
function DocName({ doc, state, workspaceId }: Omit<ItemProps, "canDelete" | "canRetry">) {
  if (openBlocker(doc)) return <b title={doc.name}>{doc.name}</b>;
  return (
    <button
      type="button"
      className="doc-open"
      onClick={() => state.openDocument(workspaceId, doc)}
      disabled={state.uploading}
      aria-label={`Open ${doc.name}`}
      title={`Open ${doc.name}`}
    >
      {doc.name}
    </button>
  );
}

// A tile names the kind on its face, so its facts leave it out.
function DocFacts({ doc, kind = true }: { doc: AtlasDocument; kind?: boolean }) {
  return (
    <span className="doc-facts">
      {doc.origin === "agent" && <span className="run-auto">Agent note</span>}
      {doc.origin === "google_drive" && <span className="run-auto">From Google Drive</span>}
      {kind && `${fileKind(doc.mimeType)} · `}
      {formatSize(doc.sizeBytes)} · <time dateTime={doc.createdAt}>{relativeTime(doc.createdAt)}</time>
    </span>
  );
}

// What went wrong, or why it can't be opened yet.
function DocNotes({ doc, canRetry, state }: Pick<ItemProps, "doc" | "canRetry" | "state">) {
  const blocker = openBlocker(doc);
  return (
    <>
      {doc.status === "failed" && (
        <span className="doc-why">
          {failureText(doc.failureReason)}
          {/* The other reasons are about the file itself: trying again would end the same way. */}
          {canRetry && doc.failureReason === "processing_error" && (
            <>
              {" "}
              <ReadAgainButton className="text-link" label="Try again" onClick={() => state.readAgain(doc)} />
            </>
          )}
        </span>
      )}
      {doc.rereadFailed && !doc.rereading && <span className="doc-facts">Reading it again didn’t work. Its earlier reading is still used.</span>}
      {blocker && <span className="doc-facts">{blocker}</span>}
    </>
  );
}

function DocStatus({ doc }: { doc: AtlasDocument }) {
  const icon =
    doc.rereading ? <WaitingIcon /> : doc.status === "ready" ? <CheckIcon /> : doc.status === "failed" ? <AlertIcon /> : <WaitingIcon />;
  return (
    <span className="doc-status">
      {icon}
      {doc.rereading ? "Reading again" : STATUS_LABEL[doc.status]}
    </span>
  );
}

function DocActions({ doc, canDelete, state, workspaceId }: Omit<ItemProps, "canRetry">) {
  return (
    <span className="doc-actions">
      {/* Kept in place when it doesn't apply, so the columns of buttons line up. */}
      {state.allowed.dates &&
        (doc.status === "ready" ? (
          <button type="button" className="icon-btn" onClick={() => state.openDates(workspaceId, doc)} aria-label={`Find dates in ${doc.name}`} title="Find dates">
            <CalendarIcon />
          </button>
        ) : (
          <span className="icon-spacer" aria-hidden="true" />
        ))}
      <button type="button" className="icon-btn" onClick={() => state.download(doc)} aria-label={`Download ${doc.name}`} title="Download">
        <DownloadIcon />
      </button>
      {/* A synced document is removed in Drive: deleted here, it would come back. Its
          place is kept, so the download buttons stay in one column. */}
      {canDelete && doc.origin === "google_drive" && <span className="icon-spacer" aria-hidden="true" />}
      {canDelete && doc.origin !== "google_drive" && (
        <button type="button" className="icon-btn danger" onClick={() => state.remove(doc)} aria-label={`Delete ${doc.name}`} title="Delete">
          <TrashIcon />
        </button>
      )}
    </span>
  );
}

function DocumentRow(item: ItemProps) {
  const { doc } = item;
  return (
    <li className={`doc-row is-${itemState(doc)}`}>
      <span className="doc-name">
        {doc.origin === "agent" ? <NoteIcon /> : <DocumentIcon size={16} />}
        <span>
          <DocName {...item} />
          <DocFacts doc={doc} />
          <DocNotes {...item} />
        </span>
      </span>
      <DocStatus doc={doc} />
      <DocActions {...item} />
    </li>
  );
}

// A tile: the kind of file large enough to tell a spreadsheet from a PDF across the room, then
// the name on up to two lines. The whole tile opens the document; its buttons sit above that.
function DocumentTile(item: ItemProps) {
  const { doc } = item;
  return (
    <li className={`doc-tile is-${itemState(doc)}`}>
      <span className="tile-face" aria-hidden="true">
        {doc.origin === "agent" ? <NoteIcon size={30} /> : <DocumentIcon size={30} />}
        <span>{fileKind(doc.mimeType)}</span>
      </span>
      <span className="tile-body">
        <DocName {...item} />
        <DocFacts doc={doc} kind={false} />
        <DocNotes {...item} />
      </span>
      <span className="tile-foot">
        <DocStatus doc={doc} />
        <DocActions {...item} />
      </span>
    </li>
  );
}

type Opened = { state: "loading" } | { state: "open"; source: OpenedSource } | { state: OpenFailure };

const FAILURE_TEXT: Record<OpenFailure, string> = {
  gone: "This document was deleted, or you no longer have access to it.",
  unread: "This document can be opened once Atlas has read it.",
  failed: "The document could not be opened. Try again in a moment.",
};

// A document opened from the list (ADR-073), to be sure it's the right file before using or
// downloading it. The viewer is the one citations open (ADR-040), here across the main column.
function DocumentPage({
  state,
  orgId,
  workspace,
  document: doc,
  onOpenNav,
}: {
  state: DocumentsState;
  orgId: string;
  workspace: Workspace;
  document: AtlasDocument;
  onOpenNav: () => void;
}) {
  const [opened, setOpened] = useState<Opened>({ state: "loading" });
  const { api, closeDocument } = state;
  const path = state.passagesPath(workspace.id, doc.id);

  useEffect(() => {
    let cancelled = false;
    api
      .json<OpenedSource>(path)
      .then((source) => !cancelled && setOpened({ state: "open", source }))
      .catch((err: unknown) => !cancelled && setOpened({ state: openFailure(err instanceof ApiError ? err.status : null) }));
    return () => {
      cancelled = true;
    };
  }, [api, path]);

  // Escape steps back to the list, as it steps back from a source's document.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && closeDocument(workspace.id);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeDocument, workspace.id]);

  return (
    <main className="chat docs">
      <header className="chat-bar">
        <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show workspaces">
          <MenuIcon />
        </button>
        <button type="button" className="icon-btn back" onClick={() => closeDocument(workspace.id)} aria-label={`Back to ${workspace.name}`} title={`Back to ${workspace.name}`}>
          <BackIcon />
        </button>
        <h1 className="title doc-title">
          <span className="name" title={doc.name}>
            {doc.name}
          </span>
          <span className="where">{workspace.name}</span>
        </h1>
        <button type="button" className="btn btn-quiet" onClick={() => void state.download(doc)} aria-label={`Download ${doc.name}`}>
          <DownloadIcon />
          Download
        </button>
      </header>
      {state.notice && (
        <div className="notice viewer-notice" role="alert">
          <AlertIcon />
          <span>{state.notice}</span>
        </div>
      )}
      <div className="doc-viewer viewer">
        {opened.state === "loading" && <p className="viewer-note thinking">Opening the document…</p>}
        {opened.state === "open" && <DocumentView api={api} orgId={orgId} source={opened.source} />}
        {opened.state !== "loading" && opened.state !== "open" && <p className="viewer-note">{FAILURE_TEXT[opened.state]}</p>}
      </div>
    </main>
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

/* ───────────── Settings ───────────── */

const personName = (p: Person) => p.displayName || p.email;

function WorkspaceSettings({ state, org, workspace }: { state: DocumentsState; org: Organization; workspace: Workspace }) {
  const [name, setName] = useState(workspace.name);
  const [visibility, setVisibility] = useState(workspace.visibility);
  const [busy, setBusy] = useState<string | null>(null); // what is being saved
  const [saved, setSaved] = useState(false);
  const [people, setPeople] = useState<{ members: Person[]; everyone: OrgMember[] } | null>(null);
  const [adding, setAdding] = useState("");
  const { loadPeople } = state;

  useEffect(() => {
    let cancelled = false;
    void loadPeople(workspace.id).then((p) => !cancelled && setPeople(p ?? { members: [], everyone: [] }));
    return () => {
      cancelled = true;
    };
    // Once per workspace: loadPeople is a new function on every render of the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  const changed = name.trim() !== workspace.name || visibility !== workspace.visibility;
  const candidates = people ? people.everyone.filter((p) => !people.members.some((m) => m.userId === p.userId)) : [];

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!changed || !name.trim() || busy) return;
    setBusy("details");
    const ok = await state.changeWorkspace(workspace.id, {
      ...(name.trim() !== workspace.name ? { name: name.trim() } : {}),
      ...(visibility !== workspace.visibility ? { visibility } : {}),
    });
    setBusy(null);
    setSaved(ok);
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    const person = candidates.find((p) => p.userId === adding);
    if (!person || busy) return;
    setSaved(false);
    setBusy("member");
    if (await state.setMember(workspace.id, person.userId, true)) {
      setPeople((p) => p && { ...p, members: [...p.members, person].sort((a, b) => a.email.localeCompare(b.email)) });
      setAdding("");
    }
    setBusy(null);
  }

  async function remove(person: Person) {
    if (busy) return;
    setSaved(false);
    setBusy(person.userId);
    if (await state.setMember(workspace.id, person.userId, false)) {
      setPeople((p) => p && { ...p, members: p.members.filter((m) => m.userId !== person.userId) });
    }
    setBusy(null);
  }

  async function archive(archived: boolean) {
    setSaved(false);
    setBusy("archive");
    await state.changeWorkspace(workspace.id, { archived });
    setBusy(null);
  }

  return (
    <div className="thread docs-page">
      {state.notice && (
        <div className="notice" role="alert">
          <AlertIcon />
          <span>{state.notice}</span>
        </div>
      )}

      <form className="ws-section" onSubmit={save} aria-labelledby="ws-details">
        <h2 id="ws-details">Details</h2>
        <label className="form-row">
          Name
          <input
            className="field"
            value={name}
            onChange={(e) => (setName(e.target.value), setSaved(false))}
            maxLength={100}
            required
          />
        </label>
        <fieldset className="tools">
          <legend className="form-row">Who can see it</legend>
          <label className="tool-option">
            <input type="radio" name="visibility" checked={visibility === "organization"} onChange={() => (setVisibility("organization"), setSaved(false))} />
            <span>
              <b>Everyone in {org.name}</b>
              <span>Every member can search and read its documents.</span>
            </span>
          </label>
          <label className="tool-option">
            <input type="radio" name="visibility" checked={visibility === "private"} onChange={() => (setVisibility("private"), setSaved(false))} />
            <span>
              <b>Private</b>
              <span>Only its members below, plus people who manage workspaces (owners and admins).</span>
            </span>
          </label>
        </fieldset>
        <div className="form-actions">
          <button type="submit" className="btn btn-secondary" disabled={!changed || !name.trim() || busy !== null}>
            {busy === "details" ? "Saving…" : "Save changes"}
          </button>
          <span className="ws-saved" role="status">
            {saved && !changed && (
              <>
                <CheckIcon />
                Saved
              </>
            )}
          </span>
        </div>
      </form>

      <section className="ws-section" aria-labelledby="ws-members">
        <h2 id="ws-members">Members</h2>
        <p>
          {workspace.visibility === "private"
            ? "The people who can open this workspace, besides owners and admins."
            : `Everyone in ${org.name} can open this workspace now. Members listed here keep access if it becomes private.`}
        </p>
        {people === null ? null : people.members.length === 0 ? (
          <p className="ws-none">No members yet.</p>
        ) : (
          <ul className="doc-list" aria-label="Members">
            {people.members.map((m) => (
              <li key={m.userId} className="ws-member">
                <span>
                  <b>{personName(m)}</b>
                  {m.displayName && <span>{m.email}</span>}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void remove(m)}
                  disabled={busy !== null}
                  aria-label={`Remove ${personName(m)} from ${workspace.name}`}
                  title="Remove"
                >
                  <CloseIcon />
                </button>
              </li>
            ))}
          </ul>
        )}
        {people && candidates.length > 0 && (
          <form className="ws-add" onSubmit={add}>
            <label className="sr-only" htmlFor="ws-add-person">
              Person to add
            </label>
            <select id="ws-add-person" className="field" value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Choose someone in {org.name}…</option>
              {candidates.map((p) => (
                <option key={p.userId} value={p.userId}>
                  {p.displayName ? `${p.displayName} (${p.email})` : p.email}
                </option>
              ))}
            </select>
            <button type="submit" className="btn btn-secondary" disabled={!adding || busy !== null}>
              {busy === "member" ? "Adding…" : "Add"}
            </button>
          </form>
        )}
      </section>

      {state.allowed.integrations && (
        <DriveSection
          api={state.api}
          base={`/organizations/${org.id}/workspaces/${workspace.id}`}
          workspace={workspace}
          returned={state.driveBack?.workspaceId === workspace.id ? state.driveBack : null}
        />
      )}

      <section className="ws-section" aria-labelledby="ws-archive">
        <h2 id="ws-archive">{workspace.archivedAt ? "Archived" : "Archive"}</h2>
        <p>
          {workspace.archivedAt
            ? `Archived ${new Date(workspace.archivedAt).toLocaleDateString("en", { dateStyle: "medium" })}. Its documents can still be read and searched, but nothing can be added or removed until it is restored.`
            : "Freeze this workspace: its documents can still be read and searched, but nothing can be added or removed. You can restore it at any time."}
        </p>
        <div className="form-actions">
          <button type="button" className="btn btn-secondary" onClick={() => void archive(!workspace.archivedAt)} disabled={busy !== null}>
            {busy === "archive" ? "Saving…" : workspace.archivedAt ? "Restore workspace" : "Archive workspace"}
          </button>
        </div>
      </section>
    </div>
  );
}
