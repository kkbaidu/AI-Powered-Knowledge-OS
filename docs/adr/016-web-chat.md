# ADR-016: Chat web app

Status: Accepted · Date: 2026-12-09

## Context
Chat existed only as an API (ADR-014). A person, or someone looking at this project, needs a
page where they can sign in, ask a question, watch the answer arrive and check its sources.
The goal is the smallest web app that does that well, not a full product UI.

## What it does
`apps/web`, a Next.js 16 app on http://localhost:3000 (started by `pnpm dev` with the API):

- Sign in; a page reload signs back in from the refresh cookie.
- Conversations of the first organization: list, open, start, delete (with a confirmation).
- Ask: the answer streams in, citations appear as numbered buttons, and a side panel shows
  the cited passage with its document, section and page. Stop cancels the answer.
- Failed and stopped answers say so; refusals before streaming (rate limit, AI not
  configured) show the API's message and give the question back.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| The web app proxies `/api/v1/*` to the API (Next.js rewrite) | The browser sees one origin: no CORS to configure, and the refresh cookie (`SameSite=Strict`, path `/api/v1/auth`, ADR-006) works unchanged | Every API call passes through the Next.js server. The API address is fixed **at build time** (`ATLAS_API_URL`, default `http://localhost:4000`): checked by starting a build with a different value, which was ignored |
| Access token in memory only, never `localStorage` | A script injected into the page could read `localStorage`; the refresh cookie is `httpOnly`, so a reload still signs in | Each tab refreshes on load |
| One refresh at a time (shared promise) | Each refresh rotates the cookie, so two at once race and one fails with `REFRESH_TOKEN_ROTATED`. React runs effects twice in development, so this happened on every page load. A test fires three requests with an expired token and expects one refresh | None |
| Read the stream with `fetch`, not `EventSource` | `EventSource` can only send GET without headers; a question is a POST with a Bearer token | A small parser of our own (tested: split bytes, split characters, CRLF, early stop) |
| The API marks the stream `Cache-Control: no-store, no-transform` | Found in the browser: Next.js gzipped the proxied stream and delivered the whole answer as one chunk at the end. `no-transform` tells any proxy (Next.js here, nginx or a CDN later) not to compress or rewrite it. Measured after: 7 chunks instead of 1 | None |
| Answers rendered as text, code blocks and citation buttons; no Markdown library | Answers can quote any document, including hostile ones. React escapes text, so nothing in an answer reaches the page as HTML. A test feeds it an `<img onerror>` | Bold, lists and links show as plain text |
| After Stop, keep the partial answer on screen instead of reloading the conversation | The API saves the interrupted answer only once it notices the closed connection, so an immediate reload could miss it (found in the browser) | The saved copy appears the next time the conversation is opened |
| Only `[n]` that match a source become buttons | Same rule as the API: the model can invent numbers | None |
| No component tests; logic in plain, tested functions, the UI checked in a browser | The DOM emulator (jsdom 31) needs Node ≥ 24.15, newer than this machine's; the risky parts are parsing and token handling, not markup | UI regressions are caught only by hand. Playwright end-to-end tests are the next step for that |
| Security headers: `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` | Cheap defaults; no clickjacking through iframes | No Content-Security-Policy yet: Next.js's development server needs inline scripts. Add a nonce-based CSP for production |

## Deployment requirement: the client's IP
The API's rate limits are keyed on the client IP (ADR-006). Through the Next.js proxy the API
sees the web server's address, and Next.js **passes the browser's own `X-Forwarded-For`
through unchanged** (checked: a request carrying `X-Forwarded-For: 6.6.6.6` arrived with
exactly that). So neither setting is safe on its own:

- `TRUST_PROXY_HOPS=0` (default): everyone shares one IP, so one attacker can use up the
  login limit for all users.
- `TRUST_PROXY_HOPS=1`: the API believes a header the visitor wrote, so limits can be dodged.

In production, put a reverse proxy or load balancer in front that **overwrites**
`X-Forwarded-For` with the real client address, and set `TRUST_PROXY_HOPS` to the number of
proxies that append to it. Locally it does not matter: every request comes from 127.0.0.1.

## Known limitations
- Only the first organization; no workspace picker (the API supports both).
- No document upload page yet; documents are uploaded through the API.
- No end-to-end tests or Content-Security-Policy (see above).

## Interview notes
- **Why proxy instead of CORS?** Same origin keeps `SameSite=Strict` cookies working and
  removes a whole class of configuration mistakes. The cost is one more hop.
- **Where do you keep the access token?** In memory. Long-lived credentials stay in an
  `httpOnly` cookie that scripts cannot read.
- **Why did the stream arrive all at once?** A proxy compressed it, and compression buffers.
  `Cache-Control: no-transform` is the standard way to say "leave this body alone".
- **What does a proxy do to client IPs?** Whatever it is told. Trust `X-Forwarded-For` only
  from proxies you run, and only as many hops as you have.
