import { describe, expect, it } from "vitest";
import { codeChallenge, newAuthorizationRequest } from "../auth/google.js";
import { CALENDAR_SCOPE, createGoogleCalendar } from "./googleCalendar.js";
import { createGoogleDrive, DRIVE_SCOPE } from "./googleDrive.js";

const REDIRECT = "https://atlas.example.com/callback";
const unsigned = (claims: unknown) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

// Both connectors, against Google's token endpoint: they must behave the same.
describe.each([
  { name: "Drive", create: createGoogleDrive, scope: DRIVE_SCOPE, unavailable: "drive_unavailable" },
  { name: "Calendar", create: createGoogleCalendar, scope: CALENDAR_SCOPE, unavailable: "calendar_unavailable" },
])("connecting $name", ({ create, scope, unavailable }) => {
  function google(answer: unknown = {}, status = 200) {
    const sent: { url: string; body: Record<string, string>; signal: unknown }[] = [];
    const client = create({
      clientId: "id",
      clientSecret: "shh",
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, body: Object.fromEntries(init.body as URLSearchParams), signal: init.signal });
        return new Response(typeof answer === "string" ? answer : JSON.stringify(answer), { status });
      }) as typeof fetch,
    });
    return { client, sent };
  }
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (err: Error & { code?: string }) => err.code ?? err.name,
    );
  const attempt = newAuthorizationRequest();

  it("asks for its own scope only, offline, with state and a PKCE challenge", () => {
    const url = new URL(google().client.authorizationUrl(attempt, REDIRECT));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "id",
      redirect_uri: REDIRECT,
      response_type: "code",
      scope: `openid email ${scope}`,
      state: attempt.state,
      code_challenge: codeChallenge(attempt.codeVerifier),
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent select_account",
      include_granted_scopes: "false",
    });
  });

  it("swaps the code, with the verifier, for a refresh token, the account and what was granted", async () => {
    const { client, sent } = google({ refresh_token: "r1", id_token: unsigned({ email: "Lin@Example.com" }), scope: `openid ${scope}` });
    expect(await client.exchange("c1", attempt, REDIRECT)).toEqual({ refreshToken: "r1", email: "lin@example.com", scopes: ["openid", scope] });
    expect(sent).toEqual([
      {
        url: "https://oauth2.googleapis.com/token",
        body: { grant_type: "authorization_code", code: "c1", code_verifier: attempt.codeVerifier, redirect_uri: REDIRECT, client_id: "id", client_secret: "shh" },
        signal: expect.any(AbortSignal) as unknown,
      },
    ]);
  });

  it("copes with an answer that names no account or scopes", async () => {
    const { client } = google({ refresh_token: "r1", id_token: unsigned({}) });
    expect(await client.exchange("c1", attempt, REDIRECT)).toEqual({ refreshToken: "r1", email: "unknown", scopes: [] });
  });

  it("calls a refused code a failed connection, not a revoked one", async () => {
    expect(await failure(google({ error: "invalid_grant" }, 400).client.exchange("c1", attempt, REDIRECT))).toBe(unavailable);
    expect(await failure(google({ id_token: unsigned({}) }).client.exchange("c1", attempt, REDIRECT))).toBe(unavailable);
    expect(await failure(google({ refresh_token: "r1" }).client.exchange("c1", attempt, REDIRECT))).toBe(unavailable);
  });

  it("gets an access token from the refresh token", async () => {
    const { client, sent } = google({ access_token: "a1" });
    expect(await client.accessToken("r1")).toBe("a1");
    expect(sent[0]!.body).toEqual({ grant_type: "refresh_token", refresh_token: "r1", client_id: "id", client_secret: "shh" });
  });

  it("tells ended access from Google being out of order", async () => {
    expect(await failure(google({ error: "invalid_grant" }, 400).client.accessToken("r1"))).toMatch(/AccessRevoked$/);
    expect(await failure(google({ error: "invalid_client" }, 401).client.accessToken("r1"))).toBe(unavailable);
    expect(await failure(google("<html>", 503).client.accessToken("r1"))).toBe(unavailable);
    expect(await failure(google({}).client.accessToken("r1"))).toBe(unavailable);
  });

  it("revokes by sending the token in the body, never in the address", async () => {
    const { client, sent } = google();
    await client.revoke("r1");
    expect(sent[0]).toMatchObject({ url: "https://oauth2.googleapis.com/revoke", body: { token: "r1" } });
  });
});
