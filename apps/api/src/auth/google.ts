import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

// Sign in with Google, as an OpenID Connect authorization-code flow with PKCE (ADR-039).
// The API is the client: it holds the secret, swaps the code for tokens server to server,
// and checks the ID token itself. The browser only ever follows redirects.

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
// Google signs ID tokens with either spelling of its issuer.
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

// What Atlas needs from the person's Google account.
export interface ExternalProfile {
  subject: string; // Google's stable id for the account
  email: string;
  emailVerified: boolean;
  name: string | null;
}

// One sign-in attempt's secrets: kept in a short-lived cookie between the two redirects.
export interface AuthorizationRequest {
  state: string; // ties Google's answer to this browser (login CSRF)
  nonce: string; // ties the ID token to this attempt (replay)
  codeVerifier: string; // PKCE: only whoever started the flow can swap the code
}

export interface OAuthProvider {
  authorizationUrl(request: AuthorizationRequest, redirectUri: string): string;
  // Swaps the code for tokens and returns the checked identity. Throws if anything is off.
  exchange(code: string, request: AuthorizationRequest, redirectUri: string): Promise<ExternalProfile>;
}

const random = () => randomBytes(32).toString("base64url");

export function newAuthorizationRequest(): AuthorizationRequest {
  return { state: random(), nonce: random(), codeVerifier: random() };
}

export const codeChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export class OAuthExchangeError extends Error {
  override name = "OAuthExchangeError";
}

interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  // Tests pass their own; production fetches Google's keys (cached, refreshed on rotation).
  keys?: JWTVerifyGetKey;
  fetch?: typeof fetch;
}

export function createGoogleProvider({ clientId, clientSecret, keys, fetch: doFetch = fetch }: GoogleOptions): OAuthProvider {
  const keySet = keys ?? createRemoteJWKSet(new URL(KEYS_URL));

  return {
    authorizationUrl(request, redirectUri) {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state: request.state,
        nonce: request.nonce,
        code_challenge: codeChallenge(request.codeVerifier),
        code_challenge_method: "S256",
        // Lets someone signed in to several Google accounts choose which.
        prompt: "select_account",
      });
      return `${AUTHORIZE_URL}?${params}`;
    },

    async exchange(code, request, redirectUri) {
      const response = await doFetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: request.codeVerifier,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new OAuthExchangeError(`Google token endpoint answered ${response.status}`);
      const { id_token: idToken } = (await response.json()) as { id_token?: unknown };
      if (typeof idToken !== "string") throw new OAuthExchangeError("Google sent no ID token");

      // Signature, issuer, audience and expiry; then the nonce, which jose does not know about.
      const { payload } = await jwtVerify(idToken, keySet, { issuer: ISSUERS, audience: clientId }).catch((err: unknown) => {
        throw new OAuthExchangeError(`ID token rejected: ${(err as Error).message}`);
      });
      if (payload.nonce !== request.nonce) throw new OAuthExchangeError("ID token nonce does not match");
      if (typeof payload.sub !== "string" || typeof payload.email !== "string") {
        throw new OAuthExchangeError("ID token has no subject or email");
      }
      return {
        subject: payload.sub,
        email: payload.email.toLowerCase(),
        emailVerified: payload.email_verified === true,
        name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 100) : null,
      };
    },
  };
}
