import { describe, expect, it } from "vitest";
import { canonicalPath, parseRoute, pathFor, syncWorkspace } from "./routes";

const C = "0b8f6a52-3c1d-4e2f-9a7b-1c2d3e4f5a6b";
const W = "7e1d2c3b-4a5f-4e6d-8c7b-9a0b1c2d3e4f";
const W2 = "11111111-2222-4333-8444-555555555555";

describe("parseRoute", () => {
  it("reads the short forms as the chats screen", () => {
    expect(parseRoute("/")).toEqual({ org: null, screen: "chats", id: null });
    expect(parseRoute("/acme")).toEqual({ org: "acme", screen: "chats", id: null });
  });

  it("reads every screen", () => {
    for (const screen of ["chats", "documents", "agents", "audit", "team", "quality", "account"] as const) {
      expect(parseRoute(`/acme/${screen}`)).toEqual({ org: "acme", screen, id: null });
    }
  });

  it("reads a conversation and a workspace", () => {
    expect(parseRoute(`/acme-corp/chats/${C}`)).toEqual({ org: "acme-corp", screen: "chats", id: C });
    expect(parseRoute(`/acme/documents/${W.toUpperCase()}`)).toEqual({ org: "acme", screen: "documents", id: W });
  });

  it("ignores a trailing slash", () => {
    expect(parseRoute("/acme/team/")).toEqual({ org: "acme", screen: "team", id: null });
  });

  it("refuses what isn't an address of the app", () => {
    expect(parseRoute("/acme/settings")).toBeNull(); // no such screen
    expect(parseRoute("/Acme/chats")).toBeNull(); // not a slug the API would make
    expect(parseRoute(`/acme/team/${C}`)).toBeNull(); // team takes no id
    expect(parseRoute("/acme/chats/not-an-id")).toBeNull();
    expect(parseRoute(`/acme/chats/${C}/more`)).toBeNull();
  });
});

describe("pathFor", () => {
  it("writes the address parseRoute reads back", () => {
    for (const path of ["/acme/chats", `/acme/chats/${C}`, `/acme/documents/${W}`, "/acme/audit"]) {
      const route = parseRoute(path)!;
      expect(pathFor(route.org!, route.screen, route.id)).toBe(path);
    }
  });

  it("drops an id from a screen that takes none", () => {
    expect(pathFor("acme", "agents", C)).toBe("/acme/agents");
  });

  it("completes the short forms", () => {
    expect(canonicalPath(parseRoute("/")!, "acme")).toBe("/acme/chats");
    expect(canonicalPath(parseRoute("/acme")!, "other")).toBe("/acme/chats");
  });
});

describe("syncWorkspace", () => {
  it("on arrival, opens the workspace the address names", () => {
    expect(syncWorkspace(undefined, W, W2)).toEqual({ agreed: W, step: { do: "open", id: W } });
    expect(syncWorkspace(undefined, W, W)).toEqual({ agreed: W, step: { do: "nothing" } });
  });

  it("on arrival at /documents, completes the address with the page's workspace", () => {
    expect(syncWorkspace(undefined, null, W)).toEqual({ agreed: W, step: { do: "replace", id: W } });
    expect(syncWorkspace(undefined, null, null)).toEqual({ agreed: null, step: { do: "nothing" } });
  });

  it("a click in the page adds a history entry", () => {
    expect(syncWorkspace(W, W, W2)).toEqual({ agreed: W2, step: { do: "push", id: W2 } });
    // "New workspace" leaves every workspace: the address goes back to /documents.
    expect(syncWorkspace(W, W, null)).toEqual({ agreed: null, step: { do: "push", id: null } });
  });

  it("Back or Forward moves the page", () => {
    expect(syncWorkspace(W2, W, W2)).toEqual({ agreed: W, step: { do: "open", id: W } });
    expect(syncWorkspace(null, W, null)).toEqual({ agreed: W, step: { do: "open", id: W } });
  });

  it("when the page refuses to move (an upload on its way), the address goes back to it", () => {
    const back = syncWorkspace(W2, W, W2); // Back asked for W
    expect(back.step).toEqual({ do: "open", id: W });
    // ...but the page stayed on W2: next time round, the page has moved away from what was agreed.
    expect(syncWorkspace(back.agreed, W, W2)).toEqual({ agreed: W2, step: { do: "push", id: W2 } });
  });

  it("does nothing once both agree", () => {
    expect(syncWorkspace(W, W, W)).toEqual({ agreed: W, step: { do: "nothing" } });
  });
});
