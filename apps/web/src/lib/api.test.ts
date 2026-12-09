import { describe, expect, it } from "vitest";
import { ApiError, createApi } from "./api";

// A stand-in for the API: answers by path, and records every request.
function fakeApi(routes: Record<string, (init: RequestInit) => Response | Promise<Response>>) {
  const calls: { path: string; auth: string | null }[] = [];
  const fetchImpl = async (path: string, init: RequestInit = {}) => {
    calls.push({ path, auth: new Headers(init.headers).get("authorization") });
    return routes[path]!(init);
  };
  return { calls, fetchImpl };
}
const ok = (data: unknown) => Response.json({ success: true, data });
const fail = (status: number, code: string) => Response.json({ success: false, error: { code, message: code } }, { status });

describe("api client", () => {
  it("sends the access token from login with each request", async () => {
    const { calls, fetchImpl } = fakeApi({
      "/api/v1/auth/login": () => ok({ accessToken: "t1" }),
      "/api/v1/organizations": () => ok({ organizations: [] }),
    });
    const api = createApi(fetchImpl);
    await api.login("me@example.com", "pw");
    expect(await api.json("/organizations")).toEqual({ organizations: [] });
    expect(calls.at(-1)).toEqual({ path: "/api/v1/organizations", auth: "Bearer t1" });
  });

  it("refreshes an expired token once, for any number of requests at the same time", async () => {
    let token = "old";
    const { calls, fetchImpl } = fakeApi({
      "/api/v1/auth/login": () => ok({ accessToken: "old" }),
      "/api/v1/auth/refresh": async () => {
        await new Promise((r) => setTimeout(r, 10));
        token = "new";
        return ok({ accessToken: "new" });
      },
      "/api/v1/organizations": (init) =>
        new Headers(init.headers).get("authorization") === `Bearer ${token}` && token === "new"
          ? ok({ organizations: [] })
          : fail(401, "TOKEN_EXPIRED"),
    });
    const api = createApi(fetchImpl);
    await api.login("me@example.com", "pw");

    await Promise.all([api.json("/organizations"), api.json("/organizations"), api.json("/organizations")]);

    expect(calls.filter((c) => c.path === "/api/v1/auth/refresh")).toHaveLength(1);
    expect(calls.at(-1)!.auth).toBe("Bearer new");
  });

  it("gives up when the session cannot be refreshed, with the API's error", async () => {
    const { calls, fetchImpl } = fakeApi({
      "/api/v1/auth/refresh": () => fail(401, "REFRESH_TOKEN_MISSING"),
      "/api/v1/organizations": () => fail(401, "AUTH_REQUIRED"),
    });
    const api = createApi(fetchImpl);
    expect(await api.restoreSession()).toBe(false);
    await expect(api.json("/organizations")).rejects.toEqual(new ApiError(401, "AUTH_REQUIRED", "AUTH_REQUIRED"));
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/auth/refresh", "/api/v1/organizations", "/api/v1/auth/refresh"]);
  });

  it("forgets the token on logout", async () => {
    const { calls, fetchImpl } = fakeApi({
      "/api/v1/auth/login": () => ok({ accessToken: "t1" }),
      "/api/v1/auth/logout": () => new Response(null, { status: 204 }),
      "/api/v1/auth/refresh": () => fail(401, "REFRESH_TOKEN_MISSING"),
      "/api/v1/organizations": () => fail(401, "AUTH_REQUIRED"),
    });
    const api = createApi(fetchImpl);
    await api.login("me@example.com", "pw");
    await api.logout();
    await api.json("/organizations").catch(() => undefined);
    expect(calls.find((c) => c.path === "/api/v1/organizations")!.auth).toBeNull();
  });
});
