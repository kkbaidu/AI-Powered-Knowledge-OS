# ADR-036: Email through a transactional outbox

Status: Accepted · Date: 2026-12-16

## Context
The first release for real users (`docs/product/first-release.md`) starts with accounts that work without the developer. That needs email: invitations, then verification and password resets. Until now, an invitation's token was returned to the inviter, who had to pass it on by hand.

Email has two failure modes that matter:
- **Sent for something that didn't happen.** The email goes out, then the transaction rolls back. The link points at an invitation that doesn't exist.
- **Not sent for something that did.** The transaction commits, then the mail server is down or the process dies. The invitation exists, and its invitee never hears about it.

Sending inside the request gets one of these wrong whichever order it's done in.

## What it does
- **An outbox table, `email_outbox`.** An email is a row, written in the same transaction as the change it's about. The invitation and its email commit together or not at all.
- **The worker sends what's due,** every 5 seconds:
  1. It claims up to 10 rows with `SELECT … FOR UPDATE SKIP LOCKED`, marks them `sending`, and gives itself a 2-minute claim.
  2. It sends each one through the mailer.
  3. A sent email is marked `sent`. A failure goes back to `pending` with a backoff of 1, 2, 4, 8 and 16 minutes. After the 6th attempt it's marked `failed` and logged as an error.
  4. A row whose worker died mid-send is due again once its claim runs out.
- **Bodies are cleared once an email is sent or given up on.** An invitation link works like a password until it's used or it expires. The row keeps who, what kind, when, and how it went.
- **One mailer, SMTP** (nodemailer), behind a small `Mailer` interface:
  - Locally, Mailpit (in `docker-compose.yml` and `compose.production.yml`) catches every email and shows it at http://localhost:8025. Nothing reaches a real inbox.
  - Amazon SES and Resend both offer SMTP, so choosing a provider at go-live is a matter of settings: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`.
- **The invitation email:** who invited you, to which organization, with what role. It also carries the accept link, how long it works, and that it only works for this address.
  - The link is `APP_URL/#invitation=<token>`. The token is after `#`, and a fragment is never sent to a server. That keeps it out of access logs, proxy logs and the `Referer` header.
  - Names are HTML-escaped. Subjects are flattened to one short line, so a crafted organization name can't add mail headers.
- **`APP_URL`,** where the web app is, is required in production. The CDK app sets it to the CloudFront address, and `compose.production.yml` to `http://localhost:8080`.
- **The inviter still gets the token once,** as before, so a person can be invited even when the email is lost. It's still single-use, and only accepted by the invited address.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| When to send | An outbox, sent by the worker | Send in the request | Only a row in the same transaction ties the email to the change: both happen or neither. The request also doesn't wait on a mail server. |
| How the worker finds work | Poll Postgres every 5s with `SKIP LOCKED` | A BullMQ job per email, as documents use | Email needs no Redis at all: one record, one place to look, and nothing to sweep up when the queue and the database disagree. `SKIP LOCKED` lets any number of workers share the work without sending one email twice at the same time. Five seconds is fast enough for email, and the query reads a partial index of due rows. |
| Delivery guarantee | At least once | At most once | A worker that dies after the mail server accepted an email, but before recording it, sends it again. A duplicate invitation is harmless. A missing one locks a person out. |
| Provider | SMTP behind an interface; Mailpit locally | A provider's API and SDK now | Every candidate (SES, Resend, Postmark) speaks SMTP. The choice can wait until there's a domain to send from, and development needs no account. |
| Secrets in the outbox | Stored until sent, then cleared | Never stored: render at send time from the token | Rendering later would need the raw token kept somewhere anyway, because only its hash is in the invitations table. Keeping it in the row for the minutes before sending, and clearing it after, is the smaller exposure. |

## Known limitations
- **No bounce or complaint handling.** An address that doesn't exist counts as sent once the mail server accepts it. Providers report bounces by webhook, and that comes with choosing one.
- **The AWS deployment has no SMTP settings yet.** A deploy today would queue emails that fail after the retries. Choosing SES or Resend at go-live adds the settings and a verified sending domain.
- **Failed emails are only logged.** There's no admin view of them, and no alarm.
- **Nothing in the web app uses this yet.** Inviting from the web, and accepting from the link, are the next step.

## Interview notes
- *What is the transactional outbox pattern?* Writing a message in the same database transaction as the state change, then delivering it from there. It solves the dual-write problem: you can't atomically commit to Postgres and to a mail server (or Kafka, or a queue), so you commit to one and relay to the other.
- *What does `SKIP LOCKED` do?* A row another transaction has locked is skipped instead of waited for. Two workers selecting due rows at the same moment each get different ones, which turns a table into a work queue safely.
- *Why at least once rather than exactly once?* Exactly once across two systems needs the other side to deduplicate. SMTP has no idempotency key. So you choose which failure to allow, and for an invitation a duplicate is the cheaper one.
- *Why put the token after `#`?* The browser never sends the fragment to a server. Query strings end up in access logs, analytics and `Referer` headers. The page's own JavaScript reads the token and sends it in a POST body.
