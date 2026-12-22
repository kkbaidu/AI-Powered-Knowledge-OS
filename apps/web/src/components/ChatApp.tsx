"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { usePathname } from "next/navigation";
import { ApiError, createApi } from "@/lib/api";
import { canonicalPath, parseRoute, pathFor, syncWorkspace, type Screen } from "@/lib/routes";
import { isPartOfTable } from "@/lib/sheetView";
import { readServerEvents } from "@/lib/serverEvents";
import type { Conversation, InvitationPreview, Message, Organization, SourceSummary } from "@/lib/types";
import { Answer, GroundingNote, NotFound } from "./Answer";
import { Rating, type FeedbackChange } from "./Feedback";
import { QualityMain, QualityPeriods, useQuality } from "./Quality";
import { AgentList, AgentsMain, useAgents } from "./Agents";
import { AuditFilters, AuditMain, useAudit } from "./Audit";
import { DocumentsMain, useDocuments, WorkspaceList } from "./Documents";
import { driveReturn, returnErrorText } from "@/lib/drive";
import { calendarErrorText, calendarReturn } from "@/lib/calendar";
import { TeamMain, TeamNav, useTeam } from "./Team";
import { AccountMain, AccountPage } from "./Account";
import { AcceptInvitation, CreateOrganization, LinkProblem, ResetPassword } from "./Onboarding";
import { AuthForm, RETURN_TO_KEY, type LinkInvitation } from "./AuthForm";
import { linkFromHash, randomSuffix, slugFrom } from "@/lib/onboarding";
import { citedNumbers } from "@/lib/answerText";
import { groupByDate } from "@/lib/dateGroups";
import {
  AlertIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronsIcon,
  CloseIcon,
  CopyIcon,
  DocumentIcon,
  Logo,
  MenuIcon,
  NewChatIcon,
  PeopleIcon,
  PersonIcon,
  FlagIcon,
  PlusIcon,
  SignOutIcon,
  StopIcon,
  TrashIcon,
} from "./Icons";
import { SourcePanel, type ShownSource } from "./SourcePanel";

const api = createApi();
const MAX_QUESTION = 2_000; // the API's limit

// The answer being written: kept apart from saved messages until the API has stored it.
interface Live {
  question: string;
  answer: string;
  sources: SourceSummary[] | null; // null until the search is done
  checking: boolean; // written; each sentence is being checked against its sources
}

// Team and your account are not tabs: they open from the menu at the foot of the rail. Each
// screen has its own address (lib/routes.ts, ADR-072).
const VIEWS: Screen[] = ["chats", "documents", "agents", "audit"];
const LAST_ORG = "atlas.organization"; // which organization to open next time: an id, not a secret

interface Me {
  id: string;
  email: string;
  displayName: string | null;
  emailSignIn: boolean;
}

// An invitation link this tab was opened with (#invitation=…), until it is accepted or set aside.
interface LinkState extends LinkInvitation {
  token: string;
}

// Why signing in with Google didn't work, by the code the API sends back (ADR-039).
const SIGN_IN_ERRORS: Record<string, string> = {
  google_cancelled: "Google sign-in was cancelled. Try again, or use your email.",
  google_email_unverified: "Your Google account's email isn't verified, so it can't be used here. Use your email and a password instead.",
  google_account_mismatch: "This email's Atlas account is linked to a different Google account. Sign in with that one, or with your password.",
  account_suspended: "This account is suspended. Ask an administrator of your organization.",
  google_unavailable: "Signing in with Google isn't set up here. Use your email.",
  google_failed: "Signing in with Google didn't work. Try again.",
};

// Take the emailed link out of the address bar, so a reload or a shared screenshot doesn't
// carry it.
const clearHash = () => window.history.replaceState(null, "", window.location.pathname + window.location.search);

// A confirmation link works once, and React runs effects twice in development: one request
// per token, whatever happens.
const verifying = new Map<string, Promise<void>>();
function verifyOnce(token: string): Promise<void> {
  let request = verifying.get(token);
  if (!request) {
    request = api.signInWithLink("/auth/verify-email", { token });
    verifying.set(token, request);
  }
  return request;
}

function rememberedOrg(): string | null {
  try {
    return localStorage.getItem(LAST_ORG);
  } catch {
    return null;
  }
}

function rememberOrg(id: string) {
  try {
    localStorage.setItem(LAST_ORG, id);
  } catch {
    // Storage refused (private mode): the first organization opens next time.
  }
}
const VIEW_LABEL: Record<Screen, string> = { chats: "Chats", documents: "Documents", agents: "Agents", audit: "Audit", team: "Team", quality: "Quality", account: "Your account" };

export function ChatApp() {
  const [phase, setPhase] = useState<"starting" | "signed-out" | "ready">("starting");
  const [org, setOrg] = useState<Organization | null>(null);
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [me, setMe] = useState<Me | null>(null);
  const [link, setLink] = useState<LinkState | null>(null);
  const [creating, setCreating] = useState(false); // another organization, from the menu
  const [accountPage, setAccountPage] = useState(false); // deleting the account, with no organization
  const [orgMenu, setOrgMenu] = useState(false);
  const [resetToken, setResetToken] = useState<string | null>(null); // #reset=…: choosing a new password
  const [badVerifyLink, setBadVerifyLink] = useState(false);
  const [authStart, setAuthStart] = useState<"forgot" | undefined>(undefined);
  const [googleOn, setGoogleOn] = useState(false);
  // Back from Google, refused: why. Read once; the page shows it only once signed out, so
  // the server's render (no window, no notice) still matches the first one here.
  const [signInNotice] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const refused = new URLSearchParams(window.location.hash.slice(1)).get("signin-error");
    return refused ? (SIGN_IN_ERRORS[refused] ?? SIGN_IN_ERRORS.google_failed!) : null;
  });
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [shown, setShown] = useState<(ShownSource & { messageId: string }) | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [navOpen, setNavOpen] = useState(false); // the conversation drawer, on narrow screens
  const [copied, setCopied] = useState<string | null>(null); // id of the answer just copied
  const [missingChat, setMissingChat] = useState(false); // the address names a conversation the API won't show
  // The address is the truth about which screen shows (ADR-072). Kept here rather than read
  // from Next.js on each render, so that moving to an address and the state that goes with it
  // (another organization, say) land in the same render: never one without the other.
  const [pathname, setPathname] = useState(usePathname());
  const parsed = useMemo(() => parseRoute(pathname), [pathname]); // never null in practice: the page answers 404 first
  // "/" names no organization: it means the one open.
  const route = useMemo(() => (parsed && !parsed.org && org ? { ...parsed, org: org.slug } : parsed), [parsed, org]);
  const view: Screen = route?.screen ?? "chats";
  const agents = useAgents(api, org);
  const docs = useDocuments(api, org);
  const audit = useAudit(api, org);
  const quality = useQuality(api, org);
  const team = useTeam(api, org);
  const [docsFor, setDocsFor] = useState<string | null>(null); // the organization docs.workspaces belong to
  const stopRef = useRef<AbortController | null>(null);
  const answerRef = useRef(""); // the live answer so far, readable after the stream ends
  const endRef = useRef<HTMLDivElement | null>(null);
  // The open conversation, readable at once: a request that comes back after the person has
  // moved on must not show its messages under another conversation.
  const activeRef = useRef<string | null>(null);
  const orgSeq = useRef(0); // only the newest organization switch may finish

  // Moves the address without a request; Next.js keeps its router in step with the History
  // API. A replace only completes the address in place, so it keeps the fragment (an
  // invitation link stays until it is used); a push is a move, and leaves it behind.
  const goTo = useCallback((path: string, how: "push" | "replace" = "push") => {
    if (path === window.location.pathname) return;
    if (how === "push") window.history.pushState(null, "", path);
    else window.history.replaceState(null, "", path + window.location.search + window.location.hash);
    setPathname(path);
  }, []);

  // Back and Forward.
  useEffect(() => {
    const moved = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", moved);
    return () => window.removeEventListener("popstate", moved);
  }, []);

  const setActive = (id: string | null) => {
    activeRef.current = id;
    setActiveId(id);
  };

  // Opens an organization: its conversations, and nothing left over from the last one. `to`
  // is an address to move to in the same render, so the two never disagree.
  const openOrg = useCallback(
    async (chosen: Organization | null, to?: { path: string; how: "push" | "replace" }) => {
      const seq = ++orgSeq.current;
      stopRef.current?.abort();
      const list = chosen ? (await api.json<{ conversations: Conversation[] }>(`/organizations/${chosen.id}/conversations`)).conversations : [];
      if (seq !== orgSeq.current) return;
      if (chosen) rememberOrg(chosen.id);
      setConversations(list);
      setOrg(chosen);
      activeRef.current = null;
      setActiveId(null);
      setMessages([]);
      setMissingChat(false);
      setShown(null);
      setCreating(false);
      setNavOpen(false);
      if (to) goTo(to.path, to.how);
    },
    [goTo],
  );

  // Signs the person in to an organization: the one asked for (just created or joined), else
  // the one the address names, else the last one used, else the first. An address naming an
  // organization the person isn't in is left as it is, to say so (below: "not available"). `fresh`
  // sets the address aside: the organization it names was just deleted.
  const enter = useCallback(
    async ({ prefer, fresh = false }: { prefer?: string; fresh?: boolean } = {}) => {
      const [{ user }, { organizations }] = await Promise.all([
        api.json<{ user: Me }>("/auth/me"),
        api.json<{ organizations: Organization[] }>("/organizations"),
      ]);
      const inAddress = fresh ? null : (parseRoute(window.location.pathname)?.org ?? null);
      const named = organizations.find((o) => o.id === prefer);
      const chosen =
        named ?? organizations.find((o) => o.slug === inAddress) ?? organizations.find((o) => o.id === rememberedOrg()) ?? organizations[0] ?? null;
      setMe(user);
      setOrgs(organizations);
      const move = chosen && (named || fresh) ? { path: pathFor(chosen.slug), how: inAddress ? ("push" as const) : ("replace" as const) } : undefined;
      await openOrg(chosen, move);
      setPhase("ready");
    },
    [openOrg],
  );

  // An invitation link: read the token from the fragment, then ask what it is for. The
  // link stays in the address bar until it is used or set aside, so a reload keeps it.
  useEffect(() => {
    function read(opened: boolean) {
      const found = linkFromHash(window.location.hash);
      if (found?.kind === "reset") return setResetToken(found.token);
      // On load, the session effect below handles a confirmation link.
      if (found?.kind === "verify" && !opened) {
        clearHash();
        verifyOnce(found.token).then(() => enter(), () => setBadVerifyLink(true));
        return;
      }
      if (found?.kind !== "invitation") return;
      const { token } = found;
      setLink({ token, preview: null, invalid: false });
      api
        .json<{ invitation: InvitationPreview }>("/invitations/lookup", { method: "POST", body: JSON.stringify({ token }) })
        .then(({ invitation }) => setLink({ token, preview: invitation, invalid: false }))
        .catch(() => setLink({ token, preview: null, invalid: true }));
    }
    const changed = () => read(false);
    // Back from Google, at "/": the refusal is read (above); bring back the screen and the
    // link the person had open. Syncing from the browser's own storage, once, on load.
    if (window.location.hash.startsWith("#signin-error=")) clearHash();
    const kept = sessionStorage.getItem(RETURN_TO_KEY);
    sessionStorage.removeItem(RETURN_TO_KEY);
    if (kept?.startsWith("/") && window.location.pathname === "/" && !window.location.hash) {
      window.history.replaceState(null, "", kept);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reading the browser's address back, once, on load
      setPathname(window.location.pathname);
    }
    read(true);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, [enter]);

  // Documents' workspaces, every time the screen opens (an agent may have added a note), noting
  // which organization they belong to: until the list for this one is in, the address can't
  // be checked against it.
  function loadDocs() {
    const id = org?.id ?? null;
    return docs.load().then(() => setDocsFor(id));
  }

  // Back from connecting Google Drive (ADR-043): that workspace's settings, where the
  // outcome shows. Read once, on load; acted on once signed in.
  const driveBack = useRef(typeof window === "undefined" ? null : driveReturn(window.location.hash));
  useEffect(() => {
    const back = driveBack.current;
    if (phase !== "ready" || !org || !back) return;
    driveBack.current = null;
    clearHash();
    if (!back.workspaceId) {
      if (back.error) setNotice(returnErrorText(back.error));
      return;
    }
    goTo(pathFor(org.slug, "documents", back.workspaceId), "replace");
    loadDocs()
      .then(() => docs.returnFromDrive(back))
      .catch(() => undefined);
    // Once, when signed in: `docs` is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, org]);

  // Back from connecting Google Calendar (ADR-058): the dates the person was adding, in the
  // same organization. Elsewhere, or when it failed, a note says how it went.
  const calendarBack = useRef(typeof window === "undefined" ? null : calendarReturn(window.location.hash));
  useEffect(() => {
    const back = calendarBack.current;
    if (phase !== "ready" || !org || !back) return;
    calendarBack.current = null;
    clearHash();
    if (back.error) setNotice(calendarErrorText(back.error));
    if (!back.to || back.to.organizationId !== org.id) return;
    const { workspaceId, documentId } = back.to;
    goTo(pathFor(org.slug, "documents", workspaceId), "replace");
    loadDocs()
      .then(() => docs.returnToDates(workspaceId, documentId))
      .catch(() => undefined);
    // Once, when signed in: `docs` is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, org]);

  // Which ways to sign in the API offers. Without an answer, email only.
  useEffect(() => {
    api
      .json<{ google: boolean }>("/auth/providers")
      .then((providers) => setGoogleOn(providers.google))
      .catch(() => undefined);
  }, []);

  // On load, a confirmation link signs in (ADR-038); otherwise the refresh cookie, if any,
  // signs the person back in.
  useEffect(() => {
    let cancelled = false;
    const found = linkFromHash(window.location.hash);
    const signedIn: Promise<boolean> =
      found?.kind === "verify"
        ? verifyOnce(found.token).then(
            () => (clearHash(), true),
            () => {
              clearHash();
              if (!cancelled) setBadVerifyLink(true);
              return api.restoreSession();
            },
          )
        : api.restoreSession();
    signedIn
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
    // "Sign in and join": with the invited address, accept at once. If that fails, the
    // invitation screen shows next, and can say why.
    if (link?.preview && link.preview.email.toLowerCase() === email.trim().toLowerCase()) {
      const joined = await join(link.token).catch(() => null);
      if (joined) return enter({ prefer: joined });
    }
    await enter();
  }

  // Accepts an invitation and returns the organization joined.
  async function join(token: string): Promise<string> {
    const { organization } = await api.json<{ organization: Organization }>("/invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
    setLinkAside();
    return organization.id;
  }

  // From an invitation link, the token goes along: it proves the address, so no email.
  async function signUp(name: string, email: string, password: string) {
    const body = { displayName: name, email, password, ...(link ? { invitationToken: link.token } : {}) };
    const { verificationRequired } = await api.json<{ verificationRequired: boolean }>("/auth/register", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!verificationRequired) await login(email, password);
    return { verificationRequired };
  }

  const askFor = (path: string) => (email: string) =>
    api.json<void>(path, { method: "POST", body: JSON.stringify({ email }) });
  const resend = askFor("/auth/verify-email/resend");
  const forgot = askFor("/auth/password-reset");

  async function chooseNewPassword(password: string) {
    await api.signInWithLink("/auth/password-reset/confirm", { token: resetToken, password });
    clearHash();
    setResetToken(null);
    await enter();
  }

  function newResetLink() {
    clearHash();
    setResetToken(null);
    setAuthStart("forgot");
  }

  function setLinkAside() {
    clearHash();
    setLink(null);
  }

  async function acceptLink() {
    if (link) await enter({ prefer: await join(link.token) });
  }

  // The slug never shows; if the one made from the name is taken, try once with an ending.
  async function createOrg(name: string) {
    const create = (slug: string) =>
      api.json<{ organization: Organization }>("/organizations", { method: "POST", body: JSON.stringify({ name, slug }) });
    let created;
    try {
      created = await create(slugFrom(name));
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== "ORGANIZATION_SLUG_TAKEN") throw err;
      created = await create(slugFrom(name, randomSuffix()));
    }
    await enter({ prefer: created.organization.id });
  }

  // Another organization is another address; the effect below that follows the address opens it.
  function chooseOrg(id: string) {
    setOrgMenu(false);
    const next = orgs.find((o) => o.id === id);
    if (!next || id === org?.id || live) return;
    goTo(pathFor(next.slug));
  }

  async function logout() {
    stopRef.current?.abort();
    await api.logout();
    // The next person to sign in here starts from their own last organization.
    goTo("/", "replace");
    document.title = "Atlas";
    setPhase("signed-out");
    setOrgMenu(false);
    setMe(null);
    setOrgs([]);
    setOrg(null);
    setConversations([]);
    setActive(null);
    setMessages([]);
    setMissingChat(false);
    setShown(null);
  }

  // The tabs and the menu move the address; the effects below show what it names. Chats comes
  // back to the conversation that was open.
  function switchView(next: Screen) {
    if (!org || next === view || live || agents.working || docs.uploading) return;
    goTo(pathFor(org.slug, next, next === "chats" ? activeId : null));
  }

  function open(id: string | null) {
    if (live || !org) return;
    setNavOpen(false);
    goTo(pathFor(org.slug, "chats", id));
  }

  // Shows one conversation, or a new one (null). Leaving an answer being written stops it, as
  // Stop does: the API keeps what was written so far.
  const showConversation = useCallback(async (orgId: string, id: string | null) => {
    stopRef.current?.abort();
    activeRef.current = id;
    setActiveId(id);
    setShown(null);
    setNotice(null);
    setMissingChat(false);
    setNavOpen(false);
    if (!id) return setMessages([]);
    try {
      const { messages: saved } = await api.json<{ messages: Message[] }>(`/organizations/${orgId}/conversations/${id}`);
      if (activeRef.current === id) setMessages(saved);
    } catch (err) {
      if (activeRef.current !== id) return;
      setMessages([]);
      // Another person's conversation, one in another organization, or one deleted: the API
      // answers the same for each, and so does the page.
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) setMissingChat(true);
      else setNotice("This conversation could not be loaded. Try again in a moment.");
    }
  }, []);

  async function remove(id: string) {
    if (!org || !window.confirm("Delete this conversation? This cannot be undone.")) return;
    await api.json(`/organizations/${org.id}/conversations/${id}`, {
      method: "DELETE",
    });
    setConversations((list) => list.filter((c) => c.id !== id));
    // Its address now leads nowhere, so it doesn't stay in the history.
    if (id === activeId) goTo(pathFor(org.slug, "chats"), "replace");
  }

  // ── Following the address (ADR-072) ──

  // An organization: follow the address there (the menu, Back, a shared link).
  useEffect(() => {
    if (phase !== "ready" || !org || !route?.org || route.org === org.slug) return;
    const next = orgs.find((o) => o.slug === route.org);
    // openOrg changes state only once the organization's conversations are in, never at once.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- see above: nothing is set synchronously
    if (next) void openOrg(next).catch(() => setNotice("That organization could not be opened. Try again in a moment."));
  }, [phase, org, orgs, route, openOrg]);

  // "/" and "/acme" are short forms: the address bar shows the full one, so that it can be
  // copied and bookmarked. Only the bar changes: `route` already reads them in full.
  useEffect(() => {
    if (phase !== "ready" || !org || !route) return;
    const full = canonicalPath(route, org.slug);
    if (full !== window.location.pathname) window.history.replaceState(null, "", full + window.location.search + window.location.hash);
  }, [phase, org, route]);

  // The screen's data, each time it opens and when the organization changes. Agents load once
  // per organization, so the agent being looked at is still there on the way back.
  const agentsFor = useRef<string | null>(null);
  // A source open beside one screen closes when the screen, or the organization, changes.
  const screenKey = `${org?.id}:${view}`;
  const [shownOn, setShownOn] = useState(screenKey);
  if (shownOn !== screenKey) {
    setShownOn(screenKey);
    setShown(null);
  }
  useEffect(() => {
    if (phase !== "ready" || !org) return;
    if (view === "agents" && agentsFor.current !== org.id) {
      agentsFor.current = org.id;
      agents.load().catch(() => undefined);
    }
    if (view === "documents") loadDocs().catch(() => undefined);
    if (view === "audit") void audit.load();
    if (view === "quality") void quality.load();
    if (view === "team") void team.load();
    // The hooks' objects are new on every render; what matters is the screen and organization.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, org?.id, view]);

  // A conversation: show the one the address names.
  useEffect(() => {
    if (phase !== "ready" || !org || route?.screen !== "chats" || route.org !== org.slug) return;
    if (route.id !== activeRef.current) void showConversation(org.id, route.id);
  }, [phase, org, route, showConversation]);

  // A workspace: Documents keeps its own state, so the address and the page follow each other
  // (syncWorkspace). Only once this organization's workspaces are in.
  const pageWs = "workspaceId" in docs.screen ? docs.screen.workspaceId : null;
  const docsReady = view === "documents" && !!org && docsFor === org.id && route?.org === org.slug;
  const docsMissing = docsReady && pageWs !== null && !docs.workspaces.some((w) => w.id === pageWs);
  const agreedWs = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!docsReady || !org) {
      agreedWs.current = undefined;
      return;
    }
    const inAddress = route?.id ?? null;
    // Back in another organization, the page may still be on the last one's workspace.
    if (inAddress === null && docsMissing) return docs.cancelNew(); // its first workspace, or the empty page
    const { agreed, step } = syncWorkspace(agreedWs.current, inAddress, pageWs);
    agreedWs.current = agreed;
    if (step.do === "open") docs.openWorkspace(step.id);
    else if (step.do !== "nothing") goTo(pathFor(org.slug, "documents", step.id), step.do);
    // `docs` is new on every render; the address and the page's workspace are what move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docsReady, route, pageWs]);

  // An address in an organization the person isn't in, or that doesn't exist (shown below).
  const orgMissing = !!route?.org && orgs.length > 0 && !orgs.some((o) => o.slug === route.org);

  // The tab's title names the screen, so the history list and bookmarks say where each leads.
  const titled = view === "chats" ? (activeId ? conversations.find((c) => c.id === activeId)?.title : null) : view === "documents" ? docs.workspace?.name : null;
  useEffect(() => {
    if (phase !== "ready" || !org) return;
    document.title = orgMissing ? "Not available · Atlas" : [titled ?? VIEW_LABEL[view], org.name, "Atlas"].join(" · ");
  }, [phase, org, view, titled, orgMissing]);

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
        // The new conversation gets its address in place: Back shouldn't return to an empty one.
        setActive(id);
        goTo(pathFor(org.slug, "chats", id), "replace");
      }
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : "Could not reach the server.");
      return;
    }

    const stop = new AbortController();
    stopRef.current = stop;
    setDraft("");
    setLive({ question, answer: "", sources: null, checking: false });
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
        } else if (event === "checking") setLive((l) => l && { ...l, checking: true });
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
      // The person may have gone to another conversation meanwhile (Back): leave its messages be.
      const here = activeRef.current === id;
      if (saved && here) setMessages(saved.messages);
      if (stopped && here) {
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
      chunkId: source?.chunkId ?? null,
      document: source ? source.document : null,
      section: source?.section ?? null,
      page: source?.page ?? null,
      text: source?.text ?? null,
      calculation: source?.calculation ?? null,
    });
  }

  function showLive(n: number) {
    const source = live?.sources?.[n - 1];
    if (source)
      setShown({
        messageId: "live",
        number: n,
        chunkId: source.chunkId,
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
  // An invitation link waits for its lookup, so the form opens knowing whom it is for.
  const lookingUp = !!link && !link.preview && !link.invalid;
  if (badVerifyLink) {
    return (
      <LinkProblem
        title="This link no longer works"
        text="It was used already, or is more than 24 hours old. If you confirmed your email before, you're all set; if not, sign in to get a new link."
        action="Continue"
        onAction={() => setBadVerifyLink(false)}
      />
    );
  }
  if (resetToken) return <ResetPassword onReset={chooseNewPassword} onNewLink={newResetLink} />;
  if (phase === "signed-out" && !lookingUp) {
    return (
      <AuthForm
        key={`${link?.token ?? "none"}:${authStart ?? ""}`}
        onSignIn={login}
        onSignUp={signUp}
        onResend={resend}
        onForgot={forgot}
        invitation={link}
        start={authStart}
        google={googleOn}
        notice={signInNotice}
      />
    );
  }

  if (phase === "signed-out" || (link && me)) {
    return link && me && !lookingUp ? (
      <AcceptInvitation
        preview={link.preview}
        invalid={link.invalid}
        accountEmail={me.email}
        onAccept={acceptLink}
        onDismiss={setLinkAside}
        onSwitchAccount={() => void logout()}
      />
    ) : (
      <main className="boot" aria-busy="true">
        <Logo size={36} />
        <span className="sr-only">Loading the invitation…</span>
      </main>
    );
  }

  if (!org || creating) {
    // With no organization there is no menu, so the account is reached from here.
    if (!org && accountPage && me) {
      return <AccountPage api={api} me={me} onDeleted={() => (setAccountPage(false), void logout())} onBack={() => setAccountPage(false)} />;
    }
    return (
      <CreateOrganization
        onCreate={createOrg}
        onCancel={org ? () => setCreating(false) : undefined}
        onSignOut={() => void logout()}
        onAccount={() => setAccountPage(true)}
      />
    );
  }

  // Say so, and show nothing of it: the person's own organizations are all the app knows of.
  if (orgMissing) {
    return (
      <LinkProblem
        title="This page isn't available"
        text="It's in an organization you're not a member of, or the link is wrong. If someone shared it with you, ask them for an invitation."
        action={`Go to ${org.name}`}
        onAction={() => goTo(pathFor(org.slug), "replace")}
      />
    );
  }

  // Saves a rating, then shows it. The thumb shows the saved state, never a hopeful one.
  async function rate(messageId: string, change: FeedbackChange): Promise<boolean> {
    if (!org || !activeId) return false;
    const url = `/organizations/${org.id}/conversations/${activeId}/messages/${messageId}/feedback`;
    try {
      const feedback = change
        ? (await api.json<{ feedback: Message["feedback"] }>(url, { method: "PUT", body: JSON.stringify(change) })).feedback
        : (await api.json<void>(url, { method: "DELETE" }), null);
      setMessages((all) => all.map((m) => (m.id === messageId ? { ...m, feedback } : m)));
      setNotice(null);
      return true;
    } catch {
      setNotice("Your feedback could not be saved. Try again in a moment.");
      return false;
    }
  }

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
        ) : view === "quality" ? (
          <QualityPeriods state={quality} onPicked={() => setNavOpen(false)} />
        ) : view === "team" ? (
          <TeamNav state={team} onPicked={() => setNavOpen(false)} />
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
        <div className="rail-foot" onKeyDown={(e) => e.key === "Escape" && orgMenu && (e.stopPropagation(), setOrgMenu(false))}>
          {orgMenu && <div className="menu-scrim" onClick={() => setOrgMenu(false)} aria-hidden="true" />}
          {orgMenu && (
            <div className="org-menu" id="org-menu" role="menu" aria-label="Organization">
              <p className="menu-label">{me?.email}</p>
              {orgs.map((o) => (
                <button key={o.id} type="button" role="menuitemradio" aria-checked={o.id === org.id} className="menu-item" onClick={() => void chooseOrg(o.id)} disabled={busy}>
                  <span className="avatar small" aria-hidden="true">
                    {o.name.charAt(0).toUpperCase()}
                  </span>
                  <span className="grow">{o.name}</span>
                  {o.id === org.id && <CheckIcon />}
                </button>
              ))}
              <hr />
              <button type="button" role="menuitem" className="menu-item" onClick={() => (setOrgMenu(false), setNavOpen(false), switchView("team"))} disabled={busy}>
                <PeopleIcon />
                <span className="grow">Team</span>
              </button>
              {quality.allowed && (
                <button type="button" role="menuitem" className="menu-item" onClick={() => (setOrgMenu(false), setNavOpen(false), switchView("quality"))} disabled={busy}>
                  <FlagIcon />
                  <span className="grow">Answer quality</span>
                </button>
              )}
              <button type="button" role="menuitem" className="menu-item" onClick={() => (setOrgMenu(false), setCreating(true))} disabled={busy}>
                <PlusIcon />
                <span className="grow">New organization</span>
              </button>
              <hr />
              <button type="button" role="menuitem" className="menu-item" onClick={() => (setOrgMenu(false), setNavOpen(false), switchView("account"))} disabled={busy}>
                <PersonIcon />
                <span className="grow">Your account</span>
              </button>
              <button type="button" role="menuitem" className="menu-item" onClick={() => void logout()}>
                <SignOutIcon />
                <span className="grow">Sign out</span>
              </button>
            </div>
          )}
          <button
            type="button"
            className="org-switch"
            onClick={() => setOrgMenu((o) => !o)}
            aria-haspopup="menu"
            aria-expanded={orgMenu}
            aria-controls={orgMenu ? "org-menu" : undefined}
          >
            <span className="avatar" aria-hidden="true">
              {org.name.charAt(0).toUpperCase()}
            </span>
            <span className="who">
              <b>{org.name}</b>
              <span>{org.role}</span>
            </span>
            <ChevronsIcon />
          </button>
        </div>
      </nav>

      {view === "agents" && org ? (
        <AgentsMain state={agents} org={org} shown={shown} onShow={setShown} onOpenNav={() => setNavOpen(true)} />
      ) : view === "documents" && docsMissing ? (
        <Missing
          title="Workspace not found"
          text="It was deleted, it's private and you're not a member, or the link is wrong."
          onOpenNav={() => setNavOpen(true)}
        />
      ) : view === "documents" && org ? (
        <DocumentsMain state={docs} org={org} onOpenNav={() => setNavOpen(true)} />
      ) : view === "audit" && org ? (
        <AuditMain state={audit} org={org} onOpenNav={() => setNavOpen(true)} />
      ) : view === "quality" && org ? (
        <QualityMain state={quality} org={org} onOpenNav={() => setNavOpen(true)} />
      ) : view === "account" && me ? (
        <AccountMain api={api} me={me} onDeleted={() => void logout()} onOpenNav={() => setNavOpen(true)} />
      ) : view === "team" && org && me ? (
        <TeamMain
          state={team}
          org={org}
          meId={me.id}
          onOpenNav={() => setNavOpen(true)}
          onDeleted={() => void enter({ fresh: true })}
          onRoleChanged={(role) => {
            setOrg({ ...org, role });
            setOrgs((list) => list.map((o) => (o.id === org.id ? { ...o, role } : o)));
          }}
        />
      ) : missingChat ? (
        <Missing
          title="Conversation not found"
          text="It was deleted, or it isn't yours: conversations are seen only by the person who started them."
          onOpenNav={() => setNavOpen(true)}
          action={{ label: "New conversation", onClick: () => open(null) }}
        />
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
                            {answer.grounding?.verdict === "not_found" ? (
                              <NotFound
                                grounding={answer.grounding}
                                draft={
                                  <Answer
                                    text={answer.content}
                                    isSource={(n) => answer.citations.some((c) => c.number === n)}
                                    onCite={(n) => showSaved(answer, n)}
                                    selected={shown?.messageId === answer.id ? shown.number : null}
                                    grounding={answer.grounding}
                                  />
                                }
                              />
                            ) : (
                              <Answer
                                text={answer.content}
                                isSource={(n) => answer.citations.some((c) => c.number === n)}
                                onCite={(n) => showSaved(answer, n)}
                                selected={shown?.messageId === answer.id ? shown.number : null}
                                grounding={answer.grounding}
                              />
                            )}
                            {answer.grounding?.verdict !== "not_found" && sourceChips(
                              [...answer.citations]
                                .sort((a, b) => a.number - b.number)
                                .map((c) => ({
                                  number: c.number,
                                  name: c.source?.document.name ?? null,
                                })),
                              (n) => showSaved(answer, n),
                              answer.id,
                            )}
                            {answer.grounding?.verdict !== "not_found" && answer.citations.some((c) => isPartOfTable(c.source)) && !answer.citations.some((c) => c.source?.calculation) && (
                              <p className="table-note">From part of a long table. For a full list or a total, check the spreadsheet.</p>
                            )}
                            <div className="actions">
                              {answer.content && answer.grounding?.verdict !== "not_found" && (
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
                              {answer.status === "complete" && !answer.id.startsWith("local-") && (
                                <Rating
                                  feedback={answer.feedback ?? null}
                                  verdict={answer.grounding?.verdict}
                                  onChange={(change) => rate(answer.id, change)}
                                />
                              )}
                              {answer.grounding && answer.grounding.verdict !== "not_found" && (
                                <GroundingNote grounding={answer.grounding} />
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
                          {live.checking && <p className="thinking checking">Checking each sentence against its sources…</p>}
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

      {shown && org && (
        // A fresh panel per source, so another citation never opens in the last one's document.
        <SourcePanel key={`${shown.messageId}:${shown.number}`} source={shown} api={api} orgId={org.id} onClose={() => setShown(null)} />
      )}
    </div>
  );
}

// What an address named isn't there for this person: deleted, someone else's, or a wrong link.
// The API answers the same for each, so the page doesn't guess which.
function Missing({
  title,
  text,
  onOpenNav,
  action,
}: {
  title: string;
  text: string;
  onOpenNav: () => void;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <main className="chat is-empty">
      <header className="chat-bar">
        <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show navigation">
          <MenuIcon />
        </button>
      </header>
      <div className="welcome agents-welcome">
        <h1>{title}</h1>
        <p>{text}</p>
        {action && (
          <button type="button" className="btn btn-primary" onClick={action.onClick}>
            {action.label}
          </button>
        )}
      </div>
    </main>
  );
}
