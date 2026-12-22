# ADR-072: An address for every screen

- Status: accepted
- Builds on: [ADR-016](016-web-chat.md), [ADR-022](022-web-documents.md), [ADR-037](037-web-onboarding.md)

## Context

The web app was one route, `/`, and one component switched between its screens with
`useState`. The address bar never changed. Reloading went back to an empty chat, Back left the
app, and a conversation or a workspace could not be bookmarked or sent to a colleague. Links
from outside already pointed at `/`: emails (`#invitation=`, `#verify=`, `#reset=`) and every
return from Google (`#signin-error=`, `#drive=…`, `#calendar=…`). Those had to keep working.

## Decision

**Addresses.** Each screen has one, starting with the organization:

| Address | Screen |
|---|---|
| `/acme/chats` | a new conversation |
| `/acme/chats/<id>` | one conversation |
| `/acme/documents` | completed to the first workspace (or the empty page) |
| `/acme/documents/<id>` | one workspace |
| `/acme/agents`, `/audit`, `/team`, `/quality`, `/account` | those screens |

`/` and `/acme` are short forms. Once the organization is known, the address bar shows the full
address, replaced in place so Back doesn't return to the short one.

- **The organization is in the address, by slug.** A person can be in several organizations,
  and a conversation link opened in the wrong one would show "not found". The slug was made for
  this: the API keeps it to URL-safe characters and never changes it, as changing it "would
  break every saved link". A screen word always follows it, so a slug can never collide with
  `/privacy` or `/terms`.
- **One catch-all page, `app/[[...path]]/page.tsx`.** It answers 404 for anything that isn't an
  address of the app (`/acme/settings`, an id that isn't a UUID), before any JavaScript runs.
  Otherwise it renders `ChatApp`, as before.
- **The address is the source of truth, and moves through the History API.** Tabs, the menu and
  the conversation list call `pushState`; effects read the address and load what it names. Next.js
  keeps its router in step with `pushState`, so nothing is fetched from the server and `ChatApp` is
  never torn down: a streaming answer, a half-typed question and the sign-in session survive.
  `ChatApp` keeps the path in its own state, so an address and the state that goes with it (a
  different organization) change in the same render, never one without the other.
- **Documents keeps its own state; the address and the page follow each other.** Its workspace
  can change from inside (a click, "New workspace", creating one) or from outside (Back, a link).
  `syncWorkspace` keeps the workspace both last agreed on: whichever side moved away from it
  changed, and the other follows. This kept the Documents component unchanged, which another
  piece of work was editing at the same time.
- **Moves push, completions replace.** Opening a screen adds a history entry. Completing an
  address does not: `/` becoming `/acme/chats`, a new conversation getting its id once the first
  question creates it, and a deleted conversation's address returning to `/acme/chats`.
- **What the person can't see looks like it doesn't exist.** A conversation the API answers
  404 for (deleted, someone else's, another organization's) shows "Conversation not found". A
  workspace missing from the person's list shows "Workspace not found". A slug that isn't one of
  their organizations shows "This page isn't available", with nothing from it: the slug is
  never sent to the API, as the app only knows the person's own organizations. The API was
  already the guard. The page only stops pretending.
- **Old links keep working.** Every link that lands on `/` with a fragment is read as before.
  The full address replaces `/` keeping the fragment, so an invitation stays in the address bar
  until it is used, as ADR-037 wants. Returns from Drive and Calendar now also give the workspace
  its own address. Signing in with Google remembers the address, not only the fragment, so a
  shared link opened while signed out leads back to it after Google.
- **The tab's title names the screen** ("Q3 budget · Acme · Atlas"), so the history list and
  bookmarks say where each one leads.

Found on the way: switching organization never reloaded the agents list, as it loaded only the
first time. It now loads once per organization.

## Known limitations

- **A workspace's settings, its dates page and the new-workspace form share their workspace's
  address.** Reloading them opens the workspace. They can get addresses of their own when
  Documents reads its screen from the address directly, instead of being kept in step with it.
- **Agents and the audit filters aren't in the address.** The selected agent and the audit
  filter reset on reload.
- **Back is never refused.** The tabs are still disabled while an answer is being written or a
  file uploads, but Back can't be. Going to another conversation stops the answer, as Stop does,
  and the API keeps what was written. Leaving Documents during an upload lets it finish in the
  background.
- **Tabs and conversations are buttons, not links.** Cmd-click doesn't open them in a new tab.
  Making them `<a href>` is the next step, with care for their disabled state.
- **Switching organization by address wasn't tried in a browser**: the account used for checking
  has one organization. It goes through the same function as the organization menu.

## Interview notes

- **Why not a Next.js route per screen?** Each page would mount its own tree, and moving
  between them would unmount `ChatApp`: the session, the conversation list and a streaming
  answer with it. The screens share one shell (rail, organization, the open source panel), so
  one page reading the address keeps them alive. Server routing still rejects bad addresses.
- **Why the slug and not the organization's id?** Both are stable. The slug is readable and was
  designed to go in URLs. The id would make every address 36 characters longer, for nothing.
- **How do you stop a shared link leaking data?** The page asks nothing the API wouldn't refuse.
  A slug resolves only among the person's own organizations, and a conversation or workspace
  id goes to the API in the organization they're in, where membership and visibility are
  checked. The page shows the same "not found" for "deleted" and "not yours", so a link reveals
  nothing about what exists.
- **What was hard?** Two sources of truth. Documents changes its workspace from inside, Back
  changes the address from outside, and naive syncing loops or fights. Remembering the last
  workspace both agreed on says which side moved. It is a pure function with tests for
  arriving, clicking, Back, and an upload refusing to move.
