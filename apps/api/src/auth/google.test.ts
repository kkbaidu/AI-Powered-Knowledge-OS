import { beforeAll, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { codeChallenge, createGoogleProvider, newAuthorizationRequest, OAuthExchangeError } from "./google.js";

const CLIENT_ID = "atlas-test.apps.googleusercontent.com";
const REDIRECT = "https://atlas.example.com/api/v1/auth/google/callback";

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const google = await generateKeyPair("RS256", { extractable: true });
  privateKey = google.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey; // someone else's key
  jwk = { ...(await exportJWK(google.publicKey)), kid: "k1", alg: "RS256" };
});

interface Claims {
  iss?: string;
  aud?: string;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  exp?: number;
}

async function idToken(claims: Claims, key = privateKey) {
  const { exp, ...rest } = claims;
  return new SignJWT({ email: "Ada@Example.com", email_verified: true, name: "Ada Lovelace", ...rest })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(claims.iss ?? "https://accounts.google.com")
    .setAudience(claims.aud ?? CLIENT_ID)
    .setSubject("google-sub-1")
    .setIssuedAt()
    .setExpirationTime(exp ?? "5m")
    .sign(key);
}

// A Google whose token endpoint answers with the given ID token, recording what it was sent.
function provider(token: string | null, status = 200) {
  const sent: URLSearchParams[] = [];
  const google = createGoogleProvider({
    clientId: CLIENT_ID,
    clientSecret: "secret",
    keys: createLocalJWKSet({ keys: [jwk] }),
    fetch: (async (_url: string, init: RequestInit) => {
      sent.push(init.body as URLSearchParams);
      return new Response(JSON.stringify(token ? { id_token: token } : {}), { status });
    }) as typeof fetch,
  });
  return { google, sent };
}

describe("Google sign-in", () => {
  it("asks for the code with state, nonce and an S256 PKCE challenge", () => {
    const attempt = newAuthorizationRequest();
    const url = new URL(provider(null).google.authorizationUrl(attempt, REDIRECT));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("state")).toBe(attempt.state);
    expect(url.searchParams.get("nonce")).toBe(attempt.nonce);
    expect(url.searchParams.get("code_challenge")).toBe(codeChallenge(attempt.codeVerifier));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    // The verifier itself never leaves the server.
    expect(url.toString()).not.toContain(attempt.codeVerifier);
  });

  it("swaps the code with the verifier and returns the checked profile", async () => {
    const attempt = newAuthorizationRequest();
    const { google, sent } = provider(await idToken({ nonce: attempt.nonce }));
    const profile = await google.exchange("the-code", attempt, REDIRECT);
    expect(profile).toEqual({ subject: "google-sub-1", email: "ada@example.com", emailVerified: true, name: "Ada Lovelace" });
    expect(sent[0]?.get("code")).toBe("the-code");
    expect(sent[0]?.get("code_verifier")).toBe(attempt.codeVerifier);
    expect(sent[0]?.get("redirect_uri")).toBe(REDIRECT);
  });

  it("reports an unverified address as such, for the caller to refuse", async () => {
    const attempt = newAuthorizationRequest();
    const { google } = provider(await idToken({ nonce: attempt.nonce, email_verified: false }));
    expect((await google.exchange("c", attempt, REDIRECT)).emailVerified).toBe(false);
  });

  it.each([
    ["another client's token", { aud: "someone-else.apps.googleusercontent.com" }],
    ["another issuer", { iss: "https://evil.example.com" }],
    ["another attempt's nonce", { nonce: "replayed" }],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 600 }],
  ])("refuses %s", async (_label, claims: Claims) => {
    const attempt = newAuthorizationRequest();
    const { google } = provider(await idToken({ nonce: attempt.nonce, ...claims }));
    await expect(google.exchange("c", attempt, REDIRECT)).rejects.toBeInstanceOf(OAuthExchangeError);
  });

  it("refuses a token signed with a key that isn't Google's", async () => {
    const attempt = newAuthorizationRequest();
    const { google } = provider(await idToken({ nonce: attempt.nonce }, otherKey));
    await expect(google.exchange("c", attempt, REDIRECT)).rejects.toBeInstanceOf(OAuthExchangeError);
  });

  it("refuses when the token endpoint says no, or sends no ID token", async () => {
    const attempt = newAuthorizationRequest();
    await expect(provider("x", 400).google.exchange("c", attempt, REDIRECT)).rejects.toThrow("answered 400");
    await expect(provider(null).google.exchange("c", attempt, REDIRECT)).rejects.toThrow("no ID token");
  });
});
