"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { ApiError, type Api } from "@/lib/api";
import { describeSteps, relativeTime, runLabel, runProblem, STATUS_LABEL, TOOL_INFO, type StepLine } from "@/lib/agentSteps";
import type { Agent, AgentRun, Organization, RunDetail, ToolName, Workspace } from "@/lib/types";
import { Answer } from "./Answer";
import {
  AlertIcon,
  ArrowUpIcon,
  BackIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DocumentIcon,
  EditIcon,
  Logo,
  MenuIcon,
  NoteIcon,
  PlusIcon,
  ReadIcon,
  SearchIcon,
  StopIcon,
  TotalIcon,
  WaitingIcon,
} from "./Icons";
import type { ShownSource } from "./SourcePanel";

const MAX_TASK = 2_000; // the API's limit
const TOOL_NAMES = Object.keys(TOOL_INFO) as ToolName[];

type Screen =
  | { kind: "none" }
  | { kind: "agent"; agentId: string }
  | { kind: "run"; agentId: string; runId: string | null } // null: the run is starting
  | { kind: "edit"; agentId: string | null }; // null: a new agent

export type Shown = ShownSource & { messageId: string };

// Everything the Agents view knows, kept by ChatApp so the sidebar and the main column
// (which ChatApp lays out) read the same state.
export function useAgents(api: Api, org: Organization | null) {
  const [loaded, setLoaded] = useState(false);
  const [allowed, setAllowed] = useState({ run: false, manage: false });
  const [agents, setAgents] = useState<Agent[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [screen, setScreen] = useState<Screen>({ kind: "none" });
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [working, setWorking] = useState<{
    input: string;
    deciding: boolean;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stopRef = useRef<AbortController | null>(null);
  const base = org ? `/organizations/${org.id}/agents` : null;

  // Loaded the first time the person opens Agents, not on every sign-in.
  const load = useCallback(async () => {
    if (!org || !base) return;
    const { permissions } = await api.json<{ permissions: string[] }>(`/organizations/${org.id}`);
    const can = {
      run: permissions.includes("agent.execute"),
      manage: permissions.includes("agent.create"),
    };
    setAllowed(can);
    if (can.run) {
      const [list, spaces] = await Promise.all([
        api.json<{ agents: Agent[] }>(base),
        api.json<{ workspaces: Workspace[] }>(`/organizations/${org.id}/workspaces`),
      ]);
      setAgents(list.agents);
      setWorkspaces(spaces.workspaces);
      setScreen((s) => (s.kind === "none" && list.agents[0] ? { kind: "agent", agentId: list.agents[0].id } : s));
    }
    setLoaded(true);
  }, [api, org, base]);

  const agent = "agentId" in screen && screen.agentId ? (agents.find((a) => a.id === screen.agentId) ?? null) : null;

  // An agent's runs, whenever its page opens. While one is queued or running (a trigger
  // started it in the background), look again every few seconds until it settles.
  useEffect(() => {
    if (!base || screen.kind !== "agent") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    api
      .json<{ runs: AgentRun[] }>(`${base}/${screen.agentId}/runs`)
      .then((r) => {
        if (cancelled) return;
        setRuns(r.runs);
        if (r.runs.some((run) => run.status === "queued" || run.status === "running")) timer = setTimeout(() => setRefresh((n) => n + 1), 5_000);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, base, screen, refresh]);

  function fail(err: unknown) {
    setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");
  }

  async function openAgent(agentId: string) {
    if (working) return;
    setNotice(null);
    setDetail(null);
    setRuns([]);
    setScreen({ kind: "agent", agentId });
  }

  async function openRun(agentId: string, runId: string) {
    if (!base || working) return;
    setNotice(null);
    try {
      setDetail(await api.json<RunDetail>(`${base}/${agentId}/runs/${runId}`));
      setScreen({ kind: "run", agentId, runId });
    } catch (err) {
      fail(err);
    }
  }

  // A run answers when it ends (ADR-017): up to a minute and a half, or sooner if it
  // pauses for approval. Stop closes the request, which the API saves as interrupted.
  async function start(agentId: string, input: string): Promise<boolean> {
    if (!base || working) return false;
    const stop = new AbortController();
    stopRef.current = stop;
    setNotice(null);
    setDetail(null);
    setWorking({ input, deciding: false });
    setScreen({ kind: "run", agentId, runId: null });
    try {
      const result = await api.json<RunDetail>(`${base}/${agentId}/runs`, {
        method: "POST",
        body: JSON.stringify({ input }),
        signal: stop.signal,
      });
      setDetail(result);
      setScreen((s) => (s.kind === "run" && s.runId === null ? { kind: "run", agentId, runId: result.run.id } : s));
      return true;
    } catch (err) {
      if (stop.signal.aborted) {
        setScreen({ kind: "agent", agentId });
      } else {
        fail(err);
        setScreen({ kind: "agent", agentId });
      }
      return false;
    } finally {
      stopRef.current = null;
      setWorking(null);
    }
  }

  async function decide(approve: boolean, reason?: string) {
    if (!base || !detail || working) return;
    const { run } = detail;
    setNotice(null);
    setWorking({ input: run.input, deciding: true });
    try {
      setDetail(
        await api.json<RunDetail>(`${base}/${run.agentId}/runs/${run.id}/decision`, {
          method: "POST",
          body: JSON.stringify(reason ? { approve, reason } : { approve }),
        }),
      );
    } catch (err) {
      fail(err);
      // Decided elsewhere (another tab): show what the run is now.
      if (err instanceof ApiError && err.code === "RUN_NOT_AWAITING_APPROVAL") await openRun(run.agentId, run.id);
    } finally {
      setWorking(null);
    }
  }

  async function save(id: string | null, body: AgentDraft): Promise<boolean> {
    if (!base) return false;
    setNotice(null);
    try {
      const { agent: saved } = await api.json<{ agent: Agent }>(id ? `${base}/${id}` : base, {
        method: id ? "PATCH" : "POST",
        body: JSON.stringify(
          id
            ? body
            : {
                ...body,
                description: body.description ?? undefined,
                workspaceId: body.workspaceId ?? undefined,
              },
        ),
      });
      setAgents((list) => [...list.filter((a) => a.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name)));
      setScreen({ kind: "agent", agentId: saved.id });
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  // On: runs by itself on each new document in its workspace, as this person (ADR-020).
  async function setTrigger(agentId: string, on: boolean) {
    if (!base) return;
    setNotice(null);
    try {
      const { agent: saved } = await api.json<{ agent: Agent }>(`${base}/${agentId}/trigger`, { method: on ? "PUT" : "DELETE" });
      setAgents((list) => list.map((a) => (a.id === saved.id ? saved : a)));
    } catch (err) {
      fail(err);
    }
  }

  async function remove(id: string) {
    if (!base || !window.confirm("Delete this agent and all of its runs? This cannot be undone.")) return;
    try {
      await api.json(`${base}/${id}`, { method: "DELETE" });
      const rest = agents.filter((a) => a.id !== id);
      setAgents(rest);
      setScreen(rest[0] ? { kind: "agent", agentId: rest[0].id } : { kind: "none" });
    } catch (err) {
      fail(err);
    }
  }

  return {
    loaded,
    load,
    allowed,
    agents,
    agent,
    workspaces,
    screen,
    setScreen,
    runs,
    detail,
    working,
    notice,
    openAgent,
    openRun,
    start,
    stop: () => stopRef.current?.abort(),
    decide,
    save,
    setTrigger,
    remove,
  };
}

export type AgentsState = ReturnType<typeof useAgents>;

/* ───────────── Sidebar ───────────── */

export function AgentList({ state, onPicked }: { state: AgentsState; onPicked: () => void }) {
  const { agents, screen, allowed, loaded, working } = state;
  const current = "agentId" in screen ? screen.agentId : null;
  return (
    <>
      {allowed.manage && (
        <div className="rail-new">
          <button
            type="button"
            onClick={() => {
              state.setScreen({ kind: "edit", agentId: null });
              onPicked();
            }}
            disabled={!!working}
          >
            <PlusIcon />
            New agent
          </button>
        </div>
      )}
      <div className="history">
        {loaded && allowed.run && agents.length === 0 && (
          <p className="none">{allowed.manage ? "No agents yet. Make one to give it tasks." : "No agents yet."}</p>
        )}
        {agents.length > 0 && (
          <section className="group" aria-labelledby="g-agents">
            <h2 id="g-agents">Agents</h2>
            <ul>
              {agents.map((a) => (
                <li key={a.id} className={a.id === current ? "convo active" : "convo"}>
                  <button
                    type="button"
                    className="open"
                    onClick={() => {
                      void state.openAgent(a.id);
                      onPicked();
                    }}
                    disabled={!!working}
                    aria-current={a.id === current ? "page" : undefined}
                    title={a.name}
                  >
                    {a.name}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}

/* ───────────── Main column ───────────── */

interface MainProps {
  state: AgentsState;
  org: Organization;
  shown: Shown | null;
  onShow: (source: Shown | null) => void;
  onOpenNav: () => void;
}

export function AgentsMain({ state, org, shown, onShow, onOpenNav }: MainProps) {
  const { screen, agent, allowed, loaded } = state;

  const bar = (title: ReactNode, actions?: ReactNode, back?: () => void) => (
    <header className="chat-bar">
      <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show agents">
        <MenuIcon />
      </button>
      {back && (
        <button type="button" className="icon-btn back" onClick={back} aria-label="Back to the agent">
          <BackIcon />
        </button>
      )}
      <h1 className="title">{title}</h1>
      {actions}
    </header>
  );

  if (!loaded) return <main className="chat">{bar("Agents")}</main>;

  if (!allowed.run) {
    return (
      <main className="chat">
        {bar("Agents")}
        <div className="welcome">
          <p className="empty-org">
            Your role in {org.name} ({org.role}) cannot use agents. An owner or admin can give you access.
          </p>
        </div>
      </main>
    );
  }

  if (screen.kind === "edit") {
    const editing = screen.agentId ? agent : null;
    return (
      <main className="chat">
        {bar(editing ? `Edit ${editing.name}` : "New agent", undefined, editing ? () => state.openAgent(editing.id) : undefined)}
        <AgentEditor key={editing?.id ?? "new"} state={state} agent={editing} />
      </main>
    );
  }

  if (screen.kind === "run" && agent) {
    return (
      <main className="chat">
        {bar(
          <>
            <span className="crumb">{agent.name}</span>
            <span className="crumb-sep" aria-hidden="true">
              /
            </span>
            Run
          </>,
          undefined,
          () => state.openAgent(agent.id),
        )}
        <RunView state={state} shown={shown} onShow={onShow} />
      </main>
    );
  }

  if (screen.kind === "agent" && agent) {
    return (
      <main className="chat">
        {bar(
          agent.name,
          allowed.manage && (
            <button type="button" className="btn btn-quiet" onClick={() => state.setScreen({ kind: "edit", agentId: agent.id })}>
              <EditIcon />
              Edit
            </button>
          ),
        )}
        <AgentPage state={state} agent={agent} />
      </main>
    );
  }

  return (
    <main className="chat is-empty">
      {bar("Agents")}
      <div className="welcome agents-welcome">
        <h1>
          Agents do the searching <span>and come back with an answer.</span>
        </h1>
        <p>
          An agent searches and reads {org.name}&apos;s documents on its own, as many times as a task needs, and cites what it used. It sees
          only what you can see, and it asks you before it saves anything.
        </p>
        {allowed.manage ? (
          <button type="button" className="btn btn-primary" onClick={() => state.setScreen({ kind: "edit", agentId: null })}>
            <PlusIcon />
            Make an agent
          </button>
        ) : (
          <p className="fine">Nobody has made an agent here yet.</p>
        )}
      </div>
    </main>
  );
}

/* ───────────── An agent's page: what it is, a task box, its runs ───────────── */

function AgentPage({ state, agent }: { state: AgentsState; agent: Agent }) {
  const [task, setTask] = useState("");
  const scope = agent.workspaceId
    ? (state.workspaces.find((w) => w.id === agent.workspaceId)?.name ?? "One workspace")
    : "All workspaces you can see";

  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = task.trim();
    if (input && (await state.start(agent.id, input))) setTask("");
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) void submit(event);
  }

  return (
    <div className="thread agent-page">
      <section className="agent-head" aria-label="About this agent">
        {agent.description && <p className="agent-description">{agent.description}</p>}
        <dl className="agent-facts">
          <dt>Works in</dt>
          <dd>{scope}</dd>
          <dt>Can</dt>
          <dd>
            <ul className="tool-list">
              {agent.tools.map((t) => (
                <li key={t}>
                  {t === "save_note" ? <NoteIcon /> : t === "read_document" ? <ReadIcon /> : t === "calculate_table" ? <TotalIcon /> : <SearchIcon />}
                  {TOOL_INFO[t]?.label ?? t}
                </li>
              ))}
            </ul>
          </dd>
          <dt>New documents</dt>
          <dd>
            <TriggerSwitch state={state} agent={agent} scope={scope} />
          </dd>
        </dl>
        <details className="instructions">
          <summary>Instructions</summary>
          <p>{agent.instructions}</p>
        </details>
      </section>

      {state.notice && <Notice text={state.notice} />}

      <form className="composer agent-task" onSubmit={submit} onClick={(e) => e.currentTarget.querySelector("textarea")?.focus()}>
        <textarea
          value={task}
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={`Give ${agent.name} a task…`}
          maxLength={MAX_TASK}
          rows={2}
          aria-label="Task"
          autoFocus
        />
        <div className="composer-row">
          <span className="scope">
            <DocumentIcon size={14} />
            <span>Runs with your access, for up to 90 seconds.</span>
          </span>
          <button type="submit" className="send" disabled={!task.trim() || !!state.working} aria-label="Run">
            <ArrowUpIcon />
          </button>
        </div>
      </form>

      <section className="runs" aria-labelledby="runs-h">
        <h2 id="runs-h">Your runs</h2>
        {state.runs.length === 0 ? (
          <p className="none">No runs yet. Give {agent.name} a task above.</p>
        ) : (
          <ul>
            {state.runs.map((r) => (
              <li key={r.id}>
                <button type="button" className={`run-row is-${r.status}`} onClick={() => state.openRun(agent.id, r.id)}>
                  <RunStatus status={r.status} />
                  <span className="run-input">
                    {r.documentId && <span className="run-auto">Auto</span>}
                    {runLabel(r)}
                  </span>
                  <time dateTime={r.startedAt}>{relativeTime(r.startedAt)}</time>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// Whether the agent runs by itself on each new document in its workspace.
function TriggerSwitch({ state, agent, scope }: { state: AgentsState; agent: Agent; scope: string }) {
  const [busy, setBusy] = useState(false);
  const on = agent.trigger !== null;
  const text = !on
    ? "Only runs when given a task."
    : agent.trigger!.runsAsYou
      ? `Runs by itself on each new document in ${scope}, as you. Its runs appear below.`
      : `Runs by itself on each new document in ${scope}, as another member.`;

  if (!state.allowed.manage) return <span className="trigger-text">{text}</span>;
  if (!agent.workspaceId) return <span className="trigger-text">Only runs when given a task. Give it one workspace to let it run on new documents.</span>;
  return (
    <span className="trigger">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Run on new documents"
        className="switch"
        disabled={busy || !!state.working}
        onClick={async () => {
          setBusy(true);
          await state.setTrigger(agent.id, !on);
          setBusy(false);
        }}
      />
      <span className="trigger-text">
        {text}
        {on && !agent.trigger!.runsAsYou && " Turn it off and on again to make it run as you."}
      </span>
    </span>
  );
}

function RunStatus({ status }: { status: AgentRun["status"] }) {
  const icon = status === "completed" ? <CheckIcon /> : status === "failed" || status === "interrupted" ? <AlertIcon /> : <WaitingIcon />;
  return (
    <span className={`run-status is-${status}`}>
      {icon}
      {STATUS_LABEL[status]}
    </span>
  );
}

/* ───────────── A run: the task, what the agent did, the answer ───────────── */

function RunView({ state, shown, onShow }: { state: AgentsState; shown: Shown | null; onShow: (s: Shown | null) => void }) {
  const { detail, working } = state;
  const [copied, setCopied] = useState(false);

  if (!detail) {
    // Starting: the request is out and nothing has come back yet.
    return (
      <div className="thread">
        <p className="question">{working?.input}</p>
        <div className="reply">
          <Logo size={26} />
          <div>
            <p className="thinking">Working: searching and reading. This can take up to a minute and a half.</p>
            <div className="actions">
              <button type="button" className="btn btn-quiet" onClick={state.stop}>
                <StopIcon />
                Stop
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const { run, citations } = detail;
  const lines = describeSteps(detail.steps);
  const problem = runProblem(run);
  const pending = lines.find((l) => l.approval === "pending");

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard refused: nothing to show.
    }
  }

  function showSource(n: number) {
    const source = citations.find((c) => c.number === n)?.source;
    onShow({
      messageId: run.id,
      number: n,
      chunkId: source?.chunkId ?? null,
      document: source ? source.document : null,
      section: source?.section ?? null,
      page: source?.page ?? null,
      text: source?.text ?? null,
    });
  }

  return (
    <div className="thread" aria-live="polite">
      <p className="question">{runLabel(run)}</p>
      <div className="reply">
        <Logo size={26} />
        <div>
          {lines.length > 0 && (
            <ol className="steps" aria-label="What the agent did">
              {lines.map((line) => (line.approval === "pending" ? null : <Step key={line.position} line={line} />))}
            </ol>
          )}

          {pending && <Approval key={pending.position} line={pending} busy={!!working} onDecide={state.decide} />}
          {working?.deciding && <p className="thinking">Carrying on. This can take up to a minute and a half.</p>}

          {run.output && (
            <>
              <Answer
                text={run.output}
                isSource={(n) => citations.some((c) => c.number === n)}
                onCite={showSource}
                selected={shown?.messageId === run.id ? shown.number : null}
              />
              {citations.length > 0 && (
                <div className="sources-row" aria-label="Sources">
                  {citations.map(({ number, source }) => {
                    const selected = shown?.messageId === run.id && shown.number === number;
                    const name = source?.document.name ?? null;
                    return (
                      <button
                        key={number}
                        type="button"
                        className={["source-chip", selected && "selected", !name && "gone"].filter(Boolean).join(" ")}
                        onClick={() => showSource(number)}
                        aria-label={`Show source ${number}${name ? `: ${name}` : ""}`}
                      >
                        <span className="cite" aria-hidden="true">
                          {number}
                        </span>
                        <span>{name ?? "Unavailable"}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}

          <div className="actions">
            {run.output && (
              <button
                type="button"
                className="icon-btn"
                onClick={() => copy(run.output!)}
                aria-label={copied ? "Copied" : "Copy answer"}
                title={copied ? "Copied" : "Copy"}
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
              </button>
            )}
            {problem && (
              <span className="status">
                <AlertIcon />
                {problem}
              </span>
            )}
          </div>
          {state.notice && <Notice text={state.notice} />}
        </div>
      </div>
    </div>
  );
}

function Step({ line }: { line: StepLine }) {
  const icon =
    line.icon === "search" ? <SearchIcon /> : line.icon === "read" ? <ReadIcon /> : line.icon === "calculate" ? <TotalIcon /> : line.icon === "note" ? <NoteIcon /> : <AlertIcon />;
  return (
    <li className={line.failed ? "step failed" : "step"}>
      {icon}
      <span className="step-text">{line.text}</span>
      {line.detail && <span className="step-detail">{line.detail}</span>}
    </li>
  );
}

// The one place the agent asks the person something: the exact note it wants to save.
function Approval({ line, busy, onDecide }: { line: StepLine; busy: boolean; onDecide: (approve: boolean, reason?: string) => void }) {
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const note = line.note!;

  return (
    <section className="approval" aria-labelledby={`approval-${line.position}`}>
      <div className="approval-head">
        <NoteIcon />
        <h2 id={`approval-${line.position}`}>Save this note?</h2>
      </div>
      <p className="approval-why">The agent wants to add it as a new document. Nothing is saved until you approve.</p>
      <div className="note-preview">
        <p className="note-title">{note.title}.md</p>
        <pre>{note.content}</pre>
      </div>
      {declining ? (
        <form
          className="decline"
          onSubmit={(e) => {
            e.preventDefault();
            onDecide(false, reason.trim() || undefined);
          }}
        >
          <label>
            <span>
              Tell the agent why <span>(optional)</span>
            </span>
            <input
              className="field"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              autoFocus
              placeholder="The numbers are wrong"
            />
          </label>
          <div className="approval-actions">
            <button type="submit" className="btn btn-secondary" disabled={busy}>
              Decline
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setDeclining(false)} disabled={busy}>
              Back
            </button>
          </div>
        </form>
      ) : (
        <div className="approval-actions">
          <button type="button" className="btn btn-primary" onClick={() => onDecide(true)} disabled={busy}>
            <CheckIcon />
            Approve and save
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => setDeclining(true)} disabled={busy}>
            <CloseIcon />
            Decline
          </button>
        </div>
      )}
    </section>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <div className="notice" role="alert">
      <AlertIcon />
      <p>{text}</p>
    </div>
  );
}

/* ───────────── Making or changing an agent ───────────── */

interface AgentDraft {
  name: string;
  description: string | null;
  instructions: string;
  workspaceId: string | null;
  tools: ToolName[];
}

function AgentEditor({ state, agent }: { state: AgentsState; agent: Agent | null }) {
  const [draft, setDraft] = useState<AgentDraft>({
    name: agent?.name ?? "",
    description: agent?.description ?? null,
    instructions: agent?.instructions ?? "",
    workspaceId: agent?.workspaceId ?? null,
    tools: agent?.tools ?? ["search_documents", "read_document", "calculate_table"],
  });
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const toggle = (tool: ToolName) =>
    set(
      "tools",
      draft.tools.includes(tool) ? draft.tools.filter((t) => t !== tool) : TOOL_NAMES.filter((t) => t === tool || draft.tools.includes(t)),
    );
  const ready = draft.name.trim() && draft.instructions.trim() && draft.tools.length > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || saving) return;
    setSaving(true);
    await state.save(agent?.id ?? null, {
      ...draft,
      name: draft.name.trim(),
      instructions: draft.instructions.trim(),
      description: draft.description?.trim() || null,
    });
    setSaving(false);
  }

  return (
    <form className="thread agent-form" onSubmit={submit}>
      {state.notice && <Notice text={state.notice} />}
      <label className="form-row">
        <span className="form-label">Name</span>
        <input
          className="field"
          value={draft.name}
          onChange={(e) => set("name", e.target.value)}
          maxLength={80}
          required
          autoFocus
          placeholder="Policy researcher"
        />
      </label>
      <label className="form-row">
        <span className="form-label">
          Description <span>(optional)</span>
        </span>
        <input
          className="field"
          value={draft.description ?? ""}
          onChange={(e) => set("description", e.target.value)}
          maxLength={300}
          placeholder="Answers questions about company policy."
        />
      </label>
      <label className="form-row">
        <span className="form-label">Instructions</span>
        <span className="form-hint">How it should work and answer. Its access is set by who runs it, not by these.</span>
        <textarea
          className="field area"
          value={draft.instructions}
          onChange={(e) => set("instructions", e.target.value)}
          maxLength={4_000}
          required
          rows={6}
          placeholder="Search more than once if the first results are thin. Answer in short bullet points."
        />
      </label>
      <label className="form-row">
        <span className="form-label">Works in</span>
        <select className="field" value={draft.workspaceId ?? ""} onChange={(e) => set("workspaceId", e.target.value || null)}>
          <option value="">All workspaces the person running it can see</option>
          {state.workspaces
            .filter((w) => !w.archivedAt || w.id === draft.workspaceId)
            .map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
                {w.visibility === "private" ? " (private)" : ""}
              </option>
            ))}
        </select>
      </label>
      <fieldset className="form-row tools">
        <legend className="form-label">Can</legend>
        {TOOL_NAMES.map((tool) => (
          <label key={tool} className="tool-option">
            <input type="checkbox" checked={draft.tools.includes(tool)} onChange={() => toggle(tool)} />
            <span>
              <b>{TOOL_INFO[tool].label}</b>
              <span>{TOOL_INFO[tool].hint}</span>
            </span>
          </label>
        ))}
        {draft.tools.length === 0 && <p className="form-hint">Pick at least one.</p>}
      </fieldset>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={!ready || saving}>
          {agent ? "Save changes" : "Make agent"}
        </button>
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() =>
            agent
              ? state.openAgent(agent.id)
              : state.setScreen(state.agents[0] ? { kind: "agent", agentId: state.agents[0].id } : { kind: "none" })
          }
        >
          Cancel
        </button>
        {agent && (
          <button type="button" className="btn btn-danger" onClick={() => state.remove(agent.id)}>
            Delete agent
          </button>
        )}
      </div>
    </form>
  );
}
