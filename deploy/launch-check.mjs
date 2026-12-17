#!/usr/bin/env node
// The first release's promise, checked end to end through the one entry point a person uses
// (ADR-046): sign up, confirm the email, make an organization and a workspace, upload a
// document, ask about it, and get a cited answer that opens at its source.
//
//   node deploy/launch-check.mjs [base] [--mailpit <url>]
//   node deploy/launch-check.mjs http://localhost:3000                  # pnpm dev
//   node deploy/launch-check.mjs http://localhost:8080                  # compose.production.yml
//
// It writes: an account, an organization and a document, all named "Launch check". It deletes
// the organization at the end, which checks deleting too; the account stays. So it runs where
// email goes to Mailpit and nobody minds the data: locally, in Compose, on a staging stack. Never against production, which keeps the read-only smoke test (ADR-032).
// It needs a Gemini key and a running worker: the worker sends the email and reads the file.
// Plain Node 22, no dependencies.

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args.splice(i, 2)[1];
};
const MAILPIT = flag("--mailpit", "http://localhost:8025").replace(/\/+$/, "");
const BASE = (args[0] ?? "http://localhost:8080").replace(/\/+$/, "");
const API = `${BASE}/api/v1`;

const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `launch-${run}@example.com`;
const PASSWORD = `launch check ${crypto.randomUUID()}`;
// A fact no model could know: the answer can only come from the uploaded document.
const DAYS = 30 + Math.floor(Math.random() * 60);
const ROOM = `Kestrel-${run.slice(-4).toUpperCase()}`;
const DOCUMENT = `# Booking policy

## Refunds
Guests who book the ${ROOM} meeting room can cancel for a full refund up to ${DAYS} days before the booking.
After that, the deposit is kept.

## Keys
Keys are collected from reception on the day of the booking.
`;

let token = null;
const started = Date.now();
const step = (text) => console.log(`  ${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${text}`);
class CheckFailed extends Error {}
const fail = (text) => {
  throw new CheckFailed(text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// fetch, with "can't reach X" in place of a stack trace when nothing answers.
const reach = (url, init) =>
  fetch(url, init).catch((err) => fail(`can't reach ${new URL(url).origin} (${err.cause?.code ?? err.message})`));

async function call(method, path, { json, body, headers = {}, expect = [200, 201] } = {}) {
  const res = await reach(`${API}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(json ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: json ? JSON.stringify(json) : body,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!expect.includes(res.status)) {
    fail(`${method} ${path} answered ${res.status}: ${data?.error?.code ?? ""} ${data?.error?.message ?? text.slice(0, 200)}`);
  }
  return data?.data;
}

// Retries `read` until it returns something, or gives up after `seconds`.
async function waitFor(what, seconds, read) {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > until) fail(`${what}: nothing after ${seconds}s`);
    await sleep(1000);
  }
}

async function main() {
  console.log(`Launch check against ${BASE} (email via ${MAILPIT})`);

  await call("GET", "/health/ready");
  step("API ready");

  const registered = await call("POST", "/auth/register", {
    json: { email: EMAIL, password: PASSWORD, displayName: "Launch check" },
  });
  if (!registered?.verificationRequired) fail("register did not ask for the email to be confirmed");
  step("signed up; the email needs confirming");

  // The worker sends it from the outbox (ADR-036), so it arrives within seconds.
  const verifyToken = await waitFor("the confirmation email", 60, async () => {
    const search = await reach(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${EMAIL}"`)}`).then((r) => r.json());
    const id = search.messages?.[0]?.ID;
    if (!id) return null;
    const message = await reach(`${MAILPIT}/api/v1/message/${id}`).then((r) => r.json());
    return /#verify=([\w-]+)/.exec(`${message.Text} ${message.HTML}`)?.[1] ?? fail("the email has no confirmation link");
  });
  step("confirmation email arrived, with its link");

  token = (await call("POST", "/auth/verify-email", { json: { token: verifyToken } })).accessToken;
  step("email confirmed and signed in");

  const { organization } = await call("POST", "/organizations", { json: { name: "Launch check", slug: `launch-check-${run}` } });
  const org = `/organizations/${organization.id}`;
  const { workspace } = await call("POST", `${org}/workspaces`, { json: { name: "Launch check" } });
  const ws = `${org}/workspaces/${workspace.id}`;
  step("organization and workspace made");

  const { document } = await call("POST", `${ws}/documents`, {
    body: DOCUMENT,
    headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent("Booking policy.md") },
  });
  const ready = await waitFor("the document to be ready", 180, async () => {
    const { document: d } = await call("GET", `${ws}/documents/${document.id}`);
    if (d.status === "failed") fail(`the document failed: ${d.failureReason ?? "no reason given"}`);
    return d.status === "ready" ? d : null;
  });
  step(`document read and indexed (${ready.name})`);

  const { conversation } = await call("POST", `${org}/conversations`, { json: { workspaceId: workspace.id } });
  const question = `How many days before a booking of the ${ROOM} room can a guest cancel for a full refund?`;
  const res = await reach(`${API}${org}/conversations/${conversation.id}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ content: question }),
  });
  if (res.status !== 200) fail(`asking answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  if (!res.headers.get("content-type")?.startsWith("text/event-stream")) fail("the answer was not streamed");

  // Server-sent events: "event: <name>\ndata: <json>\n\n".
  const events = (await res.text())
    .split("\n\n")
    .filter(Boolean)
    .map((block) => ({
      name: /^event: (.*)$/m.exec(block)?.[1],
      data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null"),
    }));
  const error = events.find((e) => e.name === "error");
  if (error) fail(`the answer failed: ${error.data.code} ${error.data.message}`);
  const done = events.find((e) => e.name === "done")?.data ?? fail("the answer never finished");
  const answer = events
    .filter((e) => e.name === "token")
    .map((e) => e.data.text)
    .join("");
  step(`answered: "${answer.replace(/\s+/g, " ").trim().slice(0, 140)}"`);

  if (done.status !== "complete") fail(`the answer ended as ${done.status}`);
  if (!answer.includes(String(DAYS))) fail(`the answer doesn't say ${DAYS} days`);
  if (done.citations.length === 0) fail("the answer cites nothing");
  if (done.grounding?.verdict === "not_found") fail("Atlas said the documents don't answer it");

  // The saved answer, as the page shows it: every citation leads to the uploaded document.
  const saved = await call("GET", `${org}/conversations/${conversation.id}`);
  const reply = saved.messages.find((m) => m.id === done.messageId) ?? fail("the answer wasn't saved");
  const cited = reply.citations.map((c) => c.source).filter(Boolean);
  if (cited.length === 0) fail("the saved answer has no sources");
  if (!cited.every((s) => s.document.id === document.id)) fail("a citation points at another document");
  step(`cites [${reply.citations.map((c) => c.number).join("], [")}] in ${ready.name}; grounding: ${done.grounding?.verdict}`);

  // The source viewer's request (ADR-040): the passage opens, and it holds the fact.
  const source = await call("GET", `${org}/sources/${cited[0].chunkId}`);
  if (!JSON.stringify(source).includes(String(DAYS))) fail("the cited passage doesn't contain the fact");
  step("the cited passage opens and holds the fact");

  // Last, the way out (ADR-049): the organization and its document go, the account stays.
  await call("DELETE", org, { json: { name: "Launch check" }, expect: [204] });
  await call("GET", org, { expect: [404] });
  step("organization deleted");

  console.log(`Launch check passed in ${((Date.now() - started) / 1000).toFixed(1)}s (account ${EMAIL})`);
}

main().catch((err) => {
  console.error(`FAIL: ${err instanceof CheckFailed ? err.message : (err.stack ?? err)}`);
  process.exit(1);
});
