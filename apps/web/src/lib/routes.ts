// Every screen has its own address (ADR-072):
//
//   /<org>/chats                 a new conversation
//   /<org>/chats/<id>            one conversation
//   /<org>/documents             the first workspace (or the empty page)
//   /<org>/documents/<id>        one workspace
//   /<org>/agents | audit | team | quality | account
//
// <org> is the organization's slug: made for URLs, and never changed once made, so a saved link
// keeps working. A screen word always follows it, so a slug can't collide with /privacy or
// /terms. "/" and "/<org>" are short forms, replaced by the full address once known.

export const SCREENS = ["chats", "documents", "agents", "audit", "team", "quality", "account"] as const;
export type Screen = (typeof SCREENS)[number];

// Only these screens take an id after them.
const WITH_ID: ReadonlySet<Screen> = new Set(["chats", "documents"]);

// The same alphabet the API accepts for a slug (apps/api/src/organizations/organizations.schemas.ts).
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Conversations and workspaces are named by UUIDs.
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AppRoute {
  org: string | null; // null: "/", the organization isn't known yet
  screen: Screen;
  id: string | null;
}

const isScreen = (word: string): word is Screen => (SCREENS as readonly string[]).includes(word);

// What an address asks for, or null when it isn't an address of the app (a 404).
export function parseRoute(pathname: string): AppRoute | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0) return { org: null, screen: "chats", id: null };
  const [org, screen = "chats", id, ...rest] = parts;
  if (rest.length > 0 || !SLUG.test(org!) || !isScreen(screen)) return null;
  if (id === undefined) return { org: org!, screen, id: null };
  if (!WITH_ID.has(screen) || !ID.test(id)) return null;
  return { org: org!, screen, id: id.toLowerCase() };
}

export function pathFor(org: string, screen: Screen = "chats", id: string | null = null): string {
  return `/${org}/${screen}${id && WITH_ID.has(screen) ? `/${id}` : ""}`;
}

// The full address for a route whose organization is known: "/" and "/acme" become "/acme/chats".
export const canonicalPath = (route: AppRoute, org: string) => pathFor(route.org ?? org, route.screen, route.id);

// Which workspace the Documents screen shows is kept by its own state (useDocuments), and the
// address must follow it both ways: a click in the page moves the page first, Back moves the
// address first. `agreed` is the workspace both last showed; whichever side has moved away
// from it is the one that changed, and the other follows. undefined: they haven't met yet,
// so the address, being what the person opened, wins.
export type WorkspaceStep =
  | { do: "open"; id: string } // the address moved: show its workspace
  | { do: "push"; id: string | null } // the page moved: a new entry in the history
  | { do: "replace"; id: string | null } // the address was only short: complete it in place
  | { do: "nothing" };

export function syncWorkspace(
  agreed: string | null | undefined,
  inAddress: string | null,
  inPage: string | null,
): { agreed: string | null; step: WorkspaceStep } {
  if (agreed === undefined || inAddress !== agreed) {
    if (inAddress === null) return { agreed: inPage, step: inPage ? { do: "replace", id: inPage } : { do: "nothing" } };
    return { agreed: inAddress, step: inAddress === inPage ? { do: "nothing" } : { do: "open", id: inAddress } };
  }
  if (inPage !== agreed) return { agreed: inPage, step: { do: "push", id: inPage } };
  return { agreed, step: { do: "nothing" } };
}
