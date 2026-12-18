import { codeChallenge, type AuthorizationRequest } from "../auth/google.js";

// Lasting access to one Google account: the part Drive and Calendar share (ADR-066). Each
// asks for its own scope and gets its own token. Signing in with Google is not this: it
// keeps no token, and checks an identity instead (auth/google.ts).

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

// Google no longer accepts the refresh token: revoked, expired, or the password changed.
// Nothing works until someone connects again.
export class GoogleAccessRevoked extends Error {
  override name = "GoogleAccessRevoked";
}

export interface GoogleOAuth {
  authorizationUrl(request: AuthorizationRequest, redirectUri: string): string;
  // Swaps the code for a refresh token. `scopes` is what the person actually granted:
  // Google lets them untick one on the consent screen.
  exchange(code: string, request: AuthorizationRequest, redirectUri: string): Promise<GoogleGrant>;
  accessToken(refreshToken: string): Promise<string>;
  revoke(refreshToken: string): Promise<void>;
}

export interface GoogleGrant {
  refreshToken: string;
  email: string;
  scopes: string[];
}

export interface GoogleClientOptions {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

interface Connector {
  scope: string;
  // The connector's own error for "Google didn't do it": its code is stored and shown.
  unavailable: (message: string) => Error;
}

export function createGoogleOAuth({ clientId, clientSecret, fetch: doFetch = fetch }: GoogleClientOptions, { scope, unavailable }: Connector): GoogleOAuth {
  const post = (url: string, body: Record<string, string>) =>
    doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(30_000),
    });

  async function tokens(body: Record<string, string>) {
    const res = await post(TOKEN_URL, { ...body, client_id: clientId, client_secret: clientSecret });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (json.error === "invalid_grant") throw new GoogleAccessRevoked("Google refused the refresh token");
    if (!res.ok) throw unavailable(`Google token endpoint answered ${res.status}`);
    return json;
  }

  return {
    authorizationUrl(request, redirectUri) {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: `openid email ${scope}`,
        state: request.state,
        code_challenge: codeChallenge(request.codeVerifier),
        code_challenge_method: "S256",
        // offline + consent: Google sends a refresh token only on a fresh consent.
        access_type: "offline",
        prompt: "consent select_account",
        include_granted_scopes: "false",
      });
      return `${AUTHORIZE_URL}?${params}`;
    },

    async exchange(code, request, redirectUri) {
      const json = await tokens({
        grant_type: "authorization_code",
        code,
        code_verifier: request.codeVerifier,
        redirect_uri: redirectUri,
      }).catch((err: unknown) => {
        // A refused code is a failed connection, not a revoked one.
        throw err instanceof GoogleAccessRevoked ? unavailable("Google refused the code") : err;
      });
      const { refresh_token: refreshToken, id_token: idToken, scope: granted } = json;
      if (typeof refreshToken !== "string" || typeof idToken !== "string") {
        throw unavailable("Google sent no refresh token or ID token");
      }
      // Straight from Google's token endpoint over TLS, and used only to show which
      // account is connected, so its claims are read without checking the signature
      // (OpenID Connect Core 3.1.3.7 allows this for the token endpoint's own response).
      const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
      return {
        refreshToken,
        email: typeof claims.email === "string" ? claims.email.toLowerCase() : "unknown",
        scopes: typeof granted === "string" ? granted.split(" ") : [],
      };
    },

    async accessToken(refreshToken) {
      const json = await tokens({ grant_type: "refresh_token", refresh_token: refreshToken });
      if (typeof json.access_token !== "string") throw unavailable("Google sent no access token");
      return json.access_token;
    },

    async revoke(refreshToken) {
      await post(REVOKE_URL, { token: refreshToken });
    },
  };
}

// The reasons in a Google API's refusal, which its status alone doesn't give.
export async function refusalReasons(res: Response): Promise<string[]> {
  const body = (await res.json().catch(() => null)) as {
    error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] };
  } | null;
  return [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])].flatMap((e) => (e.reason ? [e.reason] : []));
}

// The API is turned off in the Cloud project that owns the client ID: a setup fault, worth
// naming so nobody goes looking for a folder or a calendar that is fine.
export const isApiDisabled = (reasons: string[]) => reasons.includes("accessNotConfigured") || reasons.includes("SERVICE_DISABLED");
