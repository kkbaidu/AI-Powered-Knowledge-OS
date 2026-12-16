// The API client. The access token lives only in memory: a page reload gets a new one
// from the refresh cookie, which JavaScript cannot read. Nothing goes to localStorage,
// where any script injected into the page could read it.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createApi(fetchImpl: Fetch = (input, init) => fetch(input, init)) {
  let accessToken: string | null = null;
  let refreshing: Promise<boolean> | null = null;

  // One refresh at a time. Each refresh rotates the cookie, so two at once would race:
  // the loser's token is already spent (the API answers REFRESH_TOKEN_ROTATED). This
  // happens on every page load in development, where React runs effects twice.
  function refresh(): Promise<boolean> {
    refreshing ??= (async () => {
      try {
        const res = await fetchImpl("/api/v1/auth/refresh", { method: "POST" });
        accessToken = res.ok ? ((await res.json()) as { data: { accessToken: string } }).data.accessToken : null;
        return accessToken !== null;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function request(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    const headers = new Headers(init.headers);
    // JSON unless the caller says otherwise (an upload sends the file's own bytes).
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    const res = await fetchImpl(`/api/v1${path}`, { ...init, headers });
    // The access token lasts 15 minutes. When it runs out, refresh once and try again.
    if (res.status === 401 && retry && (await refresh())) return request(path, init, false);
    return res;
  }

  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await request(path, init);
    if (res.status === 204) return undefined as T;
    const body = (await res.json().catch(() => null)) as { data?: T; error?: { code: string; message: string } } | null;
    if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? "UNKNOWN", body?.error?.message ?? res.statusText);
    return body!.data as T;
  }

  return {
    request,
    json,
    restoreSession: refresh,
    async login(email: string, password: string) {
      const data = await json<{ accessToken: string }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      accessToken = data.accessToken;
    },
    // A link from an email that signs in (confirming the address, a new password): the API
    // answers like a login, with the refresh cookie set.
    async signInWithLink(path: string, body: object) {
      const data = await json<{ accessToken: string }>(path, { method: "POST", body: JSON.stringify(body) });
      accessToken = data.accessToken;
    },
    async logout() {
      await request("/auth/logout", { method: "POST" }, false).catch(() => undefined);
      accessToken = null;
    },
  };
}

export type Api = ReturnType<typeof createApi>;
