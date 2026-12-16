# ADR-039: Sign in with Google

Status: Accepted · Date: 2026-12-16

## Context
Accounts now work without the developer (ADR-037, ADR-038), but every person still makes and remembers one more password. The teams Atlas is for mostly already sign in to everything with Google Workspace. "Continue with Google" is the last piece of the first release's accounts work (`docs/product/first-release.md`).

The `users.password_hash` column was nullable from the start ("OAuth-only users have no password"), and sign-in already gives those accounts the same answer as a wrong password.

## What it does
- **"Continue with Google"** is at the top of sign-in and sign-up when the API has a Google client configured (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). Without them, `GET /auth/providers` says so and the button stays hidden.
- **The flow:** the button is a plain link to `GET /auth/google`.
  - That route makes a state, a nonce and a PKCE verifier, keeps them in a 10-minute httpOnly cookie, and redirects to Google.
  - Google sends the browser back to `GET /auth/google/callback`. The API checks the state against the cookie and swaps the code for tokens, server to server, with the verifier and the client secret.
  - The API checks the ID token: Google's signature, issuer, audience (this client), expiry and the nonce.
  - It sets the usual refresh cookie and redirects to the web app, which picks the session up as it does after a reload.
- **Who it signs in**, in this order:
  1. Someone who used Google before: found by Google's subject (its stable account id) in `oauth_identities`.
  2. An account with the same address: linked, because Google verified the address.
  3. Otherwise, a new account. It is confirmed, has no password, and takes its name from Google.
- **Linking an unconfirmed account removes its password.** That password was set by whoever signed up, and never proven to belong to the inbox's owner (see Decisions).
- **Refusals** come back as `#signin-error=<code>`, and the page explains them:
  - cancelled at Google;
  - the Google account's email isn't verified;
  - the address is already linked to a different Google account;
  - the account is suspended;
  - anything else.
- **An invitation survives the trip.** The page keeps the open link in `sessionStorage` while the person is at Google, and puts it back on return.
- **Audit:** `auth.oauth_linked` records `{provider, created, passwordCleared}`. The sign-in itself is `auth.signed_in`, as for a password.
- **Rate limit:** the callback shares the per-IP sign-in budget.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Flow | Authorization code + PKCE, on the API | Google Identity Services in the browser, posting an ID token | The secret and the token check stay on the server, and the browser never holds a Google token. One flow works for any OpenID provider added later. PKCE also protects a code intercepted on its way back. |
| Where the attempt lives | A short httpOnly cookie | Redis or a table | Nothing to store, expire or clean up. It is per browser by nature, which is exactly what the state check needs. Tampering gains nothing: a changed verifier fails at Google, and a changed nonce fails the token check. |
| Cookie SameSite | Lax for this cookie only | Strict, like the refresh cookie | The return from Google is a navigation another site starts, and a Strict cookie would not be sent with it. The refresh cookie stays Strict. |
| Matching | Google's subject | Email | An address can change or be reissued (a former employee's work address). The subject can't. Email is used only the first time, to link. |
| Linking by email | Yes, when Google says the address is verified | Ask the person to sign in with the password first | Google has just proven the inbox, the same proof as a reset link (ADR-038). An extra step would block most people at exactly the moment Google sign-in is meant to save them one. |
| Unconfirmed account, linked | Activate it, remove its password | Keep the password | Pre-account takeover: an attacker signs up with your address and a password they know, and never confirms. If you later arrive through Google, keeping their password would give them a way into your account. |
| Same address, different Google account | Refuse | Re-link, or add a second | This is what a reissued address looks like. Re-linking would give the old owner's Atlas account to the new owner. |
| Where the token check lives | `jose`, already a dependency | `google-auth-library` | It is about thirty lines. A test can hand it a local key set, so every refusal is unit-tested without reaching Google. |

## Known limitations
- **No way to unlink Google, or to see linked sign-ins,** in the app yet. A Google-only person can add a password through "Forgot password?".
- **AWS has no Google settings yet.** The CDK stack would need the secret in Secrets Manager and `APP_URL`'s callback registered with Google. Like SMTP (ADR-038), this waits until AWS comes back.
- **A refused callback after rate limiting answers JSON (429),** not a redirect. It's rare (30 sign-ins per IP per 15 minutes), and the page shows the raw answer.
- **Two first sign-ins at once** by the same new person: the slower one is told to try again.

## Interview notes
- *Why both state and nonce?* They protect different things. State ties Google's answer to the browser that asked: without it, an attacker could finish their own sign-in in your browser (login CSRF). The nonce ties the ID token to this attempt, so a token captured elsewhere can't be replayed.
- *Why PKCE when you have a client secret?* Defence in depth. A code leaked from the redirect (logs, a referrer header, a malicious extension) is useless without the verifier, which never left the server.
- *Why match on `sub` and not email?* Google's documentation says the same: email isn't a stable identifier. Workspace addresses get reassigned. Keying on email would hand an account to whoever gets the address next.
- *What is pre-account takeover?* Someone registers your address before you do, and keeps a way in (a password, a session) after you take the account over through a trusted provider. The fix is to drop every credential the provider's proof doesn't cover.
- *Why does the web app not get a token from the callback?* It's a redirect, so a body can't carry one, and a token in the URL would leak into history and logs. The refresh cookie is enough: the page asks for an access token with it, as on any reload.
