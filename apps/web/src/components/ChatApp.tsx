"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ApiError, createApi } from "@/lib/api";
import { readServerEvents } from "@/lib/serverEvents";
import type { Conversation, Message, Organization, SourceSummary } from "@/lib/types";
import { Answer } from "./Answer";
import { AgentList, AgentsMain, useAgents } from "./Agents";
import { AuditFilters, AuditMain, useAudit } from "./Audit";
import { DocumentsMain, useDocuments, WorkspaceList } from "./Documents";
import { citedNumbers } from "@/lib/answerText";
import { groupByDate } from "@/lib/dateGroups";
import {
  AlertIcon,
  ArrowUpIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DocumentIcon,
  Logo,
  MenuIcon,
  NewChatIcon,
  SignOutIcon,
  StopIcon,
  TrashIcon,
} from "./Icons";
import { LoginForm } from "./LoginForm";
import { SourcePanel, type ShownSource } from "./SourcePanel";

const api = createApi();
const MAX_QUESTION = 2_000; // the API's limit

// The answer being written: kept apart from saved messages until the API has stored it.
interface Live {
  question: string;
  answer: string;
  sources: SourceSummary[] | null; // null until the search is done
}

type View = "chats" | "agents" | "documents" | "audit";
const VIEWS: View[] = ["chats", "documents", "agents", "audit"];
const VIEW_LABEL: Record<View, string> = { chats: "Chats", documents: "Documents", agents: "Agents", audit: "Audit" };

export function ChatApp() {
  const [phase, setPhase] = useState<"starting" | "signed-out" | "ready">("starting");
  const [org, setOrg] = useState<Organization | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [shown, setShown] = useState<(ShownSource & { messageId: string }) | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [navOpen, setNavOpen] = useState(false); // the conversation drawer, on narrow screens
  const [copied, setCopied] = useState<string | null>(null); // id of the answer just copied
  const [view, setView] = useState<View>("chats");
  const agents = useAgents(api, org);
  const docs = useDocuments(api, org);
  const audit = useAudit(api, org);
  const stopRef = useRef<AbortController | null>(null);
  const answerRef = useRef(""); // the live answer so far, readable after the stream ends
  const endRef = useRef<HTMLDivElement | null>(null);

  const enter = useCallback(async () => {
    const { organizations } = await api.json<{ organizations: Organization[] }>("/organizations");
    const first = organizations[0] ?? null;
    if (first) {
      const list = await api.json<{ conversations: Conversation[] }>(`/organizations/${first.id}/conversations`);
      setConversations(list.conversations);
    }
    setOrg(first);
    setPhase("ready");
  }, []);

  // On load, the refresh cookie (if any) signs the person back in.
  useEffect(() => {
    let cancelled = false;
    api
      .restoreSession()
      .then((ok) => (cancelled ? undefined : ok ? enter() : setPhase("signed-out")))
      .catch(() => !cancelled && setPhase("signed-out"));
    return () => {
      cancelled = true;
    };
  }, [enter]);

  // Braces matter: newer browsers return a Promise from scrollIntoView, and an effect may
  // only return a cleanup function.
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, live?.answer]);

  async function login(email: string, password: string) {
    await api.login(email, password);
    await enter();
  }

  async function logout() {
    stopRef.current?.abort();
    await api.logout();
    setPhase("signed-out");
    setOrg(null);
    setConversations([]);
    setActiveId(null);
    setMessages([]);
    setShown(null);
    setView("chats");
  }

  function switchView(next: View) {
    if (next === view || live || agents.working || docs.uploading) return;
    setShown(null);
    setView(next);
    if (next === "agents" && !agents.loaded) agents.load().catch(() => undefined);
    // Every time, not once: another view may have changed them (an agent's note).
    if (next === "documents") docs.load().catch(() => undefined);
    if (next === "audit") void audit.load();
  }

  async function open(id: string | null) {
    if (live) return;
    setNavOpen(false);
    setActiveId(id);
    setShown(null);
    setNotice(null);
    setMessages(id && org ? (await api.json<{ messages: Message[] }>(`/organizations/${org.id}/conversations/${id}`)).messages : []);
  }

  async function remove(id: string) {
    if (!org || !window.confirm("Delete this conversation? This cannot be undone.")) return;
    await api.json(`/organizations/${org.id}/conversations/${id}`, {
      method: "DELETE",
    });
    setConversations((list) => list.filter((c) => c.id !== id));
    if (id === activeId) await open(null);
  }

  async function ask(question: string) {
    if (!org || live) return;
    setNotice(null);
    setShown(null);
    let id = activeId;
    try {
      if (!id) {
        const { conversation } = await api.json<{ conversation: Conversation }>(`/organizations/${org.id}/conversations`, {
          method: "POST",
          body: "{}",
        });
        id = conversation.id;
        setActiveId(id);
      }
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");
      return;
    }

    const stop = new AbortController();
    stopRef.current = stop;
    setDraft("");
    setLive({ question, answer: "", sources: null });
    answerRef.current = "";
    try {
      const res = await api.request(`/organizations/${org.id}/conversations/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: question }),
        signal: stop.signal,
      });
      if (!res.ok || !res.body) {
        // Refused before streaming (rate limit, AI not configured...): a normal JSON error.
        const body = (await res.json().catch(() => null)) as {
          error?: { message: string };
        } | null;
        setNotice(body?.error?.message ?? "Something went wrong.");
        setDraft(question); // nothing was saved, so give the question back
        return;
      }
      for await (const { event, data } of readServerEvents(res.body)) {
        if (event === "sources") setLive((l) => l && { ...l, sources: data as SourceSummary[] });
        else if (event === "token") {
          answerRef.current += (data as { text: string }).text;
          setLive((l) => l && { ...l, answer: answerRef.current });
        } else if (event === "error") setNotice((data as { message: string }).message);
      }
    } catch {
      if (!stop.signal.aborted) setNotice("The connection was lost before the answer finished.");
    } finally {
      stopRef.current = null;
      // What the API saved is the truth: final status, and the text of each citation. After
      // Stop, though, the API saves only once it notices the closed connection, so asking
      // now could miss it: show what we have, and the saved copy loads next time.
      const stopped = stop.signal.aborted;
      const [saved, list] = await Promise.all([
        stopped ? null : api.json<{ messages: Message[] }>(`/organizations/${org.id}/conversations/${id}`),
        api.json<{ conversations: Conversation[] }>(`/organizations/${org.id}/conversations`),
      ]).catch(() => [null, null] as const);
      if (saved) setMessages(saved.messages);
      if (stopped) {
        const local = (role: Message["role"], content: string, status: Message["status"]): Message => ({
          id: `local-${role}-${Date.now()}`,
          role,
          content,
          status,
          citations: [],
        });
        setMessages((m) => [...m, local("user", question, "complete"), local("assistant", answerRef.current, "interrupted")]);
      }
      if (list) setConversations(list.conversations);
      setLive(null);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const question = draft.trim();
    if (question) void ask(question);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) submit(event);
  }

  function showSaved(message: Message, n: number) {
    const citation = message.citations.find((c) => c.number === n);
    const source = citation?.source;
    setShown({
      messageId: message.id,
      number: n,
      document: source ? source.document : null,
      section: source?.section ?? null,
      page: source?.page ?? null,
      text: source?.text ?? null,
    });
  }

  function showLive(n: number) {
    const source = live?.sources?.[n - 1];
    if (source)
      setShown({
        messageId: "live",
        number: n,
        document: source.document,
        section: source.section,
        page: source.page,
        text: null,
      });
  }

  if (phase === "starting")
    return (
      <main className="boot" aria-busy="true">
        <Logo size={36} />
        <span className="sr-only">Loading…</span>
      </main>
    );
  if (phase === "signed-out") return <LoginForm onLogin={login} />;

  async function copy(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1600);
    } catch {
      // Clipboard refused (permissions, insecure context): nothing to show.
    }
  }

  const activeTitle = conversations.find((c) => c.id === activeId)?.title ?? "New conversation";
  const busy = !!live;
  const empty = !!org && messages.length === 0 && !live;

  // A turn is a question and the answer that follows it.
  const turns: { question: Message; answer?: Message }[] = [];
  for (const m of messages) {
    if (m.role === "user" || turns.length === 0) turns.push({ question: m });
    else turns[turns.length - 1].answer = m;
  }

  const composer = (
    <div className="composer-dock">
      <form className="composer" onSubmit={submit} onClick={(e) => e.currentTarget.querySelector("textarea")?.focus()}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={empty ? "Ask a question…" : "Ask a follow-up…"}
          maxLength={MAX_QUESTION}
          rows={1}
          disabled={!org}
          aria-label="Question"
          autoFocus
        />
        <div className="composer-row">
          <span className="scope">
            <DocumentIcon size={14} />
            <span>{org ? `Searches ${org.name}'s documents` : "No organization"}</span>
          </span>
          {draft.length > MAX_QUESTION * 0.8 && (
            <span className="count">
              {draft.length.toLocaleString()} / {MAX_QUESTION.toLocaleString()}
            </span>
          )}
          {live ? (
            <button type="button" className="send" onClick={() => stopRef.current?.abort()} aria-label="Stop answer">
              <StopIcon />
            </button>
          ) : (
            <button type="submit" className="send" disabled={!org || !draft.trim()} aria-label="Ask">
              <ArrowUpIcon />
            </button>
          )}
        </div>
      </form>
      {!empty && <p className="fineprint">Answers come only from documents you can access. Check the source before you act on one.</p>}
    </div>
  );

  function sourceChips(items: { number: number; name: string | null }[], onOpen: (n: number) => void, messageId: string) {
    if (items.length === 0) return null;
    return (
      <div className="sources-row" aria-label="Sources">
        {items.map(({ number, name }) => {
          const selected = shown?.messageId === messageId && shown.number === number;
          return (
            <button
              key={number}
              type="button"
              className={["source-chip", selected && "selected", !name && "gone"].filter(Boolean).join(" ")}
              onClick={() => onOpen(number)}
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
    );
  }

  return (
    <div className={shown ? "app with-sources" : "app"}>
      <div className={navOpen ? "scrim open" : "scrim"} onClick={() => setNavOpen(false)} aria-hidden="true" />
      <nav className={navOpen ? "rail open" : "rail"} aria-label="Navigation" onKeyDown={(e) => e.key === "Escape" && setNavOpen(false)}>
        <div className="rail-head">
          <Logo size={26} />
          <span className="name">Atlas</span>
          <button type="button" className="icon-btn close" onClick={() => setNavOpen(false)} aria-label="Close conversations">
            <CloseIcon />
          </button>
        </div>
        {org && (
          <div className="views" role="tablist" aria-label="Show">
            {VIEWS.filter((v) => v !== "audit" || audit.allowed).map((v) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={view === v}
                className={view === v ? "view active" : "view"}
                onClick={() => switchView(v)}
                disabled={view !== v && (busy || !!agents.working || docs.uploading)}
              >
                {VIEW_LABEL[v]}
              </button>
            ))}
          </div>
        )}
        {view === "agents" ? (
          <AgentList state={agents} onPicked={() => setNavOpen(false)} />
        ) : view === "documents" ? (
          <WorkspaceList state={docs} onPicked={() => setNavOpen(false)} />
        ) : view === "audit" ? (
          <AuditFilters state={audit} onPicked={() => setNavOpen(false)} />
        ) : (
          <>
            <div className="rail-new">
              <button type="button" onClick={() => open(null)} disabled={!org || busy}>
                <NewChatIcon />
                New conversation
              </button>
            </div>
            <div className="history">
              {conversations.length === 0 && <p className="none">Your conversations will appear here.</p>}
              {groupByDate(conversations).map((group) => (
                <section key={group.label} className="group" aria-labelledby={`g-${group.label}`}>
                  <h2 id={`g-${group.label}`}>{group.label}</h2>
                  <ul>
                    {group.items.map((c) => (
                      <li key={c.id} className={c.id === activeId ? "convo active" : "convo"}>
                        <button
                          type="button"
                          className="open"
                          onClick={() => open(c.id)}
                          disabled={busy}
                          aria-current={c.id === activeId ? "page" : undefined}
                          title={c.title}
                        >
                          {c.title}
                        </button>
                        <button type="button" className="icon-btn delete" aria-label={`Delete ${c.title}`} onClick={() => remove(c.id)} disabled={busy}>
                          <TrashIcon />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          </>
        )}
        <div className="rail-foot">
          <span className="avatar" aria-hidden="true">
            {org?.name.charAt(0).toUpperCase() ?? "?"}
          </span>
          <span className="who">
            <b>{org?.name ?? "No organization"}</b>
            {org && <span>{org.role}</span>}
          </span>
          <button type="button" className="icon-btn" onClick={logout} aria-label="Sign out" title="Sign out">
            <SignOutIcon />
          </button>
        </div>
      </nav>

      {view === "agents" && org ? (
        <AgentsMain state={agents} org={org} shown={shown} onShow={setShown} onOpenNav={() => setNavOpen(true)} />
      ) : view === "documents" && org ? (
        <DocumentsMain state={docs} org={org} onOpenNav={() => setNavOpen(true)} />
      ) : view === "audit" && org ? (
        <AuditMain state={audit} org={org} onOpenNav={() => setNavOpen(true)} />
      ) : (
          <main className={empty ? "chat is-empty" : "chat"}>
            <header className="chat-bar">
              <button type="button" className="icon-btn mobile" onClick={() => setNavOpen(true)} aria-label="Show conversations" aria-expanded={navOpen}>
                <MenuIcon />
              </button>
              <h1 className="title">{activeTitle}</h1>
              <button type="button" className="icon-btn mobile" onClick={() => open(null)} disabled={!org || busy} aria-label="New conversation">
                <NewChatIcon />
              </button>
            </header>

            {!org ? (
              <div className="welcome">
                <p className="empty-org">You are not in an organization yet. Create one or accept an invitation first.</p>
              </div>
            ) : empty ? (
              <div className="welcome">
                <h1>
                  What do you want to know <span>from {org.name}&apos;s documents?</span>
                </h1>
                {notice && (
                  <div className="notice" role="alert">
                    <AlertIcon />
                    <p>{notice}</p>
                  </div>
                )}
                {composer}
              </div>
            ) : (
              <>
                <div className="thread" aria-live="polite">
                  {turns.map(({ question, answer }) => (
                    <div key={question.id} className="turn">
                      <p className="question">{question.content}</p>
                      {answer && (
                        <div className="reply">
                          <Logo size={26} />
                          <div>
                            <Answer
                              text={answer.content}
                              isSource={(n) => answer.citations.some((c) => c.number === n)}
                              onCite={(n) => showSaved(answer, n)}
                              selected={shown?.messageId === answer.id ? shown.number : null}
                            />
                            {sourceChips(
                              [...answer.citations]
                                .sort((a, b) => a.number - b.number)
                                .map((c) => ({
                                  number: c.number,
                                  name: c.source?.document.name ?? null,
                                })),
                              (n) => showSaved(answer, n),
                              answer.id,
                            )}
                            <div className="actions">
                              {answer.content && (
                                <button
                                  type="button"
                                  className="icon-btn"
                                  onClick={() => copy(answer.id, answer.content)}
                                  aria-label={copied === answer.id ? "Copied" : "Copy answer"}
                                  title={copied === answer.id ? "Copied" : "Copy"}
                                >
                                  {copied === answer.id ? <CheckIcon /> : <CopyIcon />}
                                </button>
                              )}
                              {answer.status !== "complete" && (
                                <span className="status">
                                  <AlertIcon />
                                  {answer.status === "interrupted" ? "Stopped before it finished" : "The AI could not finish this answer"}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                  {live && (
                    <div className="turn">
                      <p className="question">{live.question}</p>
                      <div className="reply">
                        <Logo size={26} />
                        <div>
                          {live.answer ? (
                            <Answer
                              text={live.answer}
                              isSource={(n) => n >= 1 && n <= (live.sources?.length ?? 0)}
                              onCite={showLive}
                              selected={shown?.messageId === "live" ? shown.number : null}
                            />
                          ) : (
                            <p className="thinking">{live.sources ? `Reading ${live.sources.length} passages…` : "Searching your documents…"}</p>
                          )}
                          {live.sources &&
                            sourceChips(
                              citedNumbers(live.answer, (n) => n >= 1 && n <= live.sources!.length).map((n) => ({
                                number: n,
                                name: live.sources![n - 1]!.document.name,
                              })),
                              showLive,
                              "live",
                            )}
                        </div>
                      </div>
                    </div>
                  )}
                  {notice && (
                    <div className="notice" role="alert">
                      <AlertIcon />
                      <p>{notice}</p>
                    </div>
                  )}
                  <div ref={endRef} />
                </div>
                {composer}
              </>
            )}
          </main>
      )}

      {shown && <SourcePanel source={shown} onClose={() => setShown(null)} />}
    </div>
  );
}
