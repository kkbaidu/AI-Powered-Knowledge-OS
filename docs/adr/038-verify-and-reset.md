# ADR-038: Confirming email, and resetting a password

Status: Accepted · Date: 2026-12-16

## Context
Since ADR-037, anyone can sign up from the web app. Two things were still missing:
- **Proof of the address.** Accounts started `active` because there was no way to confirm an email. So anyone could sign up as someone else's address, and keep it from its owner.
- **A way back in.** A forgotten password locked a person out for good, unless the developer reset it in the database.

The users table always expected a third state, `pending_verification`, and sign-in already refused it (`EMAIL_NOT_VERIFIED`). Nothing used it.

## What it does
- **Sign-up waits for the email.** A new account is `pending_verification`. In the same transaction, a link goes to the outbox (ADR-036): `APP_URL/#verify=<token>`, working for 24 hours. Signing in before that is refused, and the page says where the link went and offers **Send the link again**.
- **The link confirms the address and signs in.** Opening it is the proof. A second sign-in step would add nothing, so the page goes straight on to creating an organization.
- **Except from an invitation.** Signing up from an invitation link sends its token along. If it's a live invitation for that same address, the account starts `active` with no email: the invitation already came through that inbox.
- **Forgot password:** the person enters an email. The answer is the same for every address, and a link goes out only if the address has an account: `APP_URL/#reset=<token>`, working once, for 30 minutes. Choosing a new password:
  - ends every other session;
  - signs in here;
  - confirms the address, if it wasn't already.
- **One token table, `account_tokens`**, for both kinds:
  - stored as a SHA-256 hash, like refresh tokens;
  - each new link replaces the person's earlier one of the same kind;
  - used up by a single `DELETE … RETURNING`, so two clicks can't both succeed.
- **Rate limits** on "send me a link" (resend, reset): 3 per address per IP every 15 minutes, and 20 per IP an hour, shared between the two. Opening a link isn't limited: there's nothing to guess.
- **Audit:** `auth.email_verified`, `auth.password_reset_requested` (with nobody as the actor, since whoever asked isn't known to be the owner) and `auth.password_reset`, on the person's account.
- **`deploy/create-account.sh` is gone.** It existed because the web app had no sign-up. The first person now signs up like everyone else.
- **The smoke test** checks three things: sign-up asks for confirmation; the right password is refused until then; and the refresh cookie is `Secure` in production. It reads the cookie flag from sign-out, which clears the cookie with the same attributes.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Before confirming | No access at all | Signed in, with a banner and limits | An unconfirmed account could create an organization and invite people under someone else's address. Partial access would need every feature to ask "confirmed yet?". One gate at sign-in is simpler and leaves no gaps. |
| After the link | Signed in | "Confirmed. Now sign in." | The link already proves the inbox, which is what a password reset trusts too. Asking for the password again just adds a step at the moment people are deciding whether to stay. |
| Invitation sign-ups | Trusted without an email | Confirm them too | The invitation was emailed to that address, and the token is 256 random bits. A second email for the same proof is pure friction, at exactly the moment someone is joining a team. |
| Reset answer | 202 for every address | "No account with that email" | The reset form is unauthenticated, so the answer mustn't tell strangers who has an account. Sign-up still does, accepted in ADR-006. |
| Reset link lifetime | 30 minutes, once | 24 hours | A reset link sitting in an inbox works like a password for whoever reads it. People use it within minutes. |
| After a reset | Every other session ends | Keep them | A reset often follows a suspected break-in. A thief's session must not outlive the password they used. |
| Token storage | One table, with a purpose | A column on users, or a JWT | Single use needs server-side state anyway. A table keeps the hash, expiry and replacement rules in one place, and a purpose column stops a confirmation link from being used as a reset link. |

## Known limitations
- **Response time** for "forgot password" is a little longer when the address has an account (writing the token and the email). The difference is milliseconds, and the per-address limit keeps measuring it slow. Sending after the response would remove it.
- **Accounts that are never confirmed stay forever.** They hold the address until someone resets the password through that inbox, which also confirms it. A clean-up of stale pending accounts can come later.
- **The AWS deployment has no SMTP settings yet** (ADR-036). Without them, nobody can confirm an account there. Choosing SES or Resend comes before going live.
- **No "change my email" or "change my password while signed in"** yet.

## Interview notes
- *Why can't the reset form say "no such account"?* It's unauthenticated. Anyone could use it to test which addresses are customers, which helps phishing and credential stuffing. Answering 202 for everyone gives nothing away.
- *How do you make a link single-use under concurrency?* Use one statement that both checks and consumes: `DELETE … WHERE token_hash = $1 AND expires_at > now() RETURNING user_id`. Only one transaction can delete the row. A "SELECT, then UPDATE used = true" has a window where two requests both pass the check.
- *Why end other sessions on a password reset?* The common reason for a reset is "someone else may be in". Changing the password without ending sessions would leave an attacker's refresh token working.
- *Why hash a token that expires in 30 minutes?* A database backup or a read replica lives much longer than 30 minutes, and a leaked live token is a free password reset. Hashing costs nothing, and the stored value can't be used.
