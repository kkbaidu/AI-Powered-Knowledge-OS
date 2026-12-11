"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ApiError, createApi } from "@/lib/api";
import { readServerEvents } from "@/lib/serverEvents";
import type { Conversation, Message, Organization, SourceSummary } from "@/lib/types";
import { Answer } from "./Answer";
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
  }

  async function open(id: string | null) {
    if (live) return;
    setActiveId(id);
    setShown(null);
    setNotice(null);
    setMessages(id && org ? (await api.json<{ messages: Message[] }>(`/organizations/${org.id}/conversations/${id}`)).messages : []);
  }

  async function remove(id: string) {
    if (!org || !window.confirm("Delete this conversation? This cannot be undone.")) return;
    await api.json(`/organizations/${org.id}/conversations/${id}`, { method: "DELETE" });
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
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        setNotice(body?.error?.message ?? "Something went wrong.");
        setDraft(question); // nothing was saved, so give the question back
        return;
      }
      for await (const { event, data } of readServerEvents(res.body)) {
        if (event === "sources") setLive((l) => l && { ...l, sources: data as SourceSummary[] });
        else if (event === "token") {
          answerRef.current += (data as { text: string }).text;
          setLive((l) => l && { ...l, answer: answerRef.current });
        }
        else if (event === "error") setNotice((data as { message: string }).message);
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
    if (source) setShown({ messageId: "live", number: n, document: source.document, section: source.section, page: source.page, text: null });
  }

  if (phase === "starting") return <main className="center muted">Loading…</main>;
  if (phase === "signed-out") return <LoginForm onLogin={login} />;

  return (
    <div className={shown ? "app with-sources" : "app"}>
      <nav className="sidebar" aria-label="Conversations">
        <div className="org">{org?.name ?? "No organization"}</div>
        <button type="button" className="new" onClick={() => open(null)} disabled={!org || !!live}>
          + New conversation
        </button>
        <ul>
          {conversations.map((c) => (
            <li key={c.id} className={c.id === activeId ? "active" : undefined}>
              <button type="button" className="title" onClick={() => open(c.id)} disabled={!!live}>
                {c.title}
              </button>
              <button type="button" className="link delete" aria-label={`Delete ${c.title}`} onClick={() => remove(c.id)} disabled={!!live}>
                ✕
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="link logout" onClick={logout}>
          Sign out
        </button>
      </nav>

      <main className="chat">
        <div className="messages" aria-live="polite">
          {!org && <p className="muted center">You are not in an organization yet. Create one or accept an invitation first.</p>}
          {org && messages.length === 0 && !live && (
            <p className="muted center">Ask anything about the documents you can see in {org.name}.</p>
          )}
          {messages.map((m) =>
            m.role === "user" ? (
              <p key={m.id} className="question">
                {m.content}
              </p>
            ) : (
              <div key={m.id} className="reply">
                <Answer
                  text={m.content}
                  isSource={(n) => m.citations.some((c) => c.number === n)}
                  onCite={(n) => showSaved(m, n)}
                  selected={shown?.messageId === m.id ? shown.number : null}
                />
                {m.status !== "complete" && (
                  <p className="status">{m.status === "interrupted" ? "Stopped before it finished." : "The AI could not finish this answer."}</p>
                )}
              </div>
            ),
          )}
          {live && (
            <>
              <p className="question">{live.question}</p>
              <div className="reply">
                {live.answer ? (
                  <Answer
                    text={live.answer}
                    isSource={(n) => n >= 1 && n <= (live.sources?.length ?? 0)}
                    onCite={showLive}
                    selected={shown?.messageId === "live" ? shown.number : null}
                  />
                ) : (
                  <p className="muted">{live.sources ? `Reading ${live.sources.length} passages…` : "Searching your documents…"}</p>
                )}
              </div>
            </>
          )}
          {notice && (
            <p className="error" role="alert">
              {notice}
            </p>
          )}
          <div ref={endRef} />
        </div>

        <form className="composer" onSubmit={submit}>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Ask a question (Enter to send, Shift+Enter for a new line)"
            maxLength={MAX_QUESTION}
            rows={2}
            disabled={!org}
            aria-label="Question"
          />
          {live ? (
            <button type="button" onClick={() => stopRef.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!org || !draft.trim()}>
              Ask
            </button>
          )}
        </form>
      </main>

      {shown && <SourcePanel source={shown} onClose={() => setShown(null)} />}
    </div>
  );
}
