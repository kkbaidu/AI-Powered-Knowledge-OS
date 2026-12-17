# ADR-047: Production email through Amazon SES

Status: Accepted · Date: 2026-12-17

## Context
Atlas sends three kinds of email through its outbox (ADR-036): invitations, email confirmation (ADR-038) and password resets. Locally they go to Mailpit. The AWS stack passed no email settings, so production fell back to the local defaults: `localhost:1025`, from `no-reply@atlas.localhost`. Every confirmation would have failed, and nobody could finish signing up except with Google. The launch checklist listed it as the blocker. The owner chose Amazon SES.

## Decision
- **SES's API, signed with the worker's role, not SMTP.**
  - SES also offers SMTP, but that needs an IAM user, a long-lived key, and a derived SMTP password in Secrets Manager, all to store and rotate.
  - The API call uses the task role's short-lived credentials, like S3 and CloudWatch already do. There is no secret at all.
  - `MAIL_TRANSPORT=ses` picks it. SMTP stays the default, for Mailpit locally and for any SMTP provider in Compose.
- **Only the worker may send, and only as the domain.** Its role gets `ses:SendEmail` on `identity/<domain>`, and nothing else gets SES. The API and release task know the settings, because every container checks its config at start, but can't send.
- **The domain lives in its own stack, `AtlasMail`.** It is deployed once by hand, and its identity is retained even if the stack is deleted.
  - Recreating an SES identity issues new DKIM keys, and the DNS records would have to be added again.
  - The app and data stacks were deleted once already (ADR-035), and will be again.
  - The stack outputs the three DKIM CNAMEs to add at the DNS provider.
- **Production refuses to start without real email settings.**
  - It needs `MAIL_FROM`, and either `MAIL_TRANSPORT=ses` or an explicit `SMTP_HOST`.
  - A default must never decide where a real person's email goes. This is the same rule as `APP_URL` (ADR-036): fail at start, not in the first customer's inbox.
- **The domain and From address are in `cdk.json`** (`mailDomain`, `mailFrom`). Synth stops with a clear message until they are set, and the From address must be on the domain.
- **The deploy policy names SES** (`ses:*` among the services Atlas uses, ADR-032), so CloudFormation can create the identity. The policy is applied by an administrator, so `deploy/set-execution-policy.sh` must run once before `AtlasMail` deploys.

## Results
- API:
  - the SES mailer sends one message, from the configured address, in text and HTML;
  - a refusal from SES fails the send, so the outbox retries it;
  - config refuses production without a host or From address, and refuses SES without a region.
- Infra:
  - only the worker's policy has `ses:SendEmail`, and only on the domain;
  - the domain identity is kept on deletion and has three DKIM records.
- Results: API 321 unit and 354 integration tests, infra 36 tests, all passing; lint and typecheck are clean.
- Compose sets its own `MAIL_FROM` and keeps Mailpit.

## Going live with it
1. An administrator runs `deploy/set-execution-policy.sh` (adds SES to the deploy policy).
2. Set `mailDomain` and `mailFrom` in `infra/cdk.json`, then `cdk deploy AtlasMail` once.
3. Add the three DKIM CNAMEs from its outputs at the DNS provider. SES verifies the domain within about an hour of them resolving. Adding SPF and DMARC records is good practice too.
4. **Request production access in the SES console.** A new account is in the SES sandbox: it can only send to verified addresses, 200 a day. AWS usually answers within a day.
5. Deploy as usual. The worker sends through SES from then on.

## Known limitations
- **Bounces and complaints aren't handled.** SES can publish them to SNS, and the outbox could stop mailing an address that bounces. Pilot volume is tiny. SES will suspend an account whose bounce rate stays high, so this matters before wider use.
- **Delivery isn't tracked past SES.** "Sent" means SES accepted it, not that it reached the inbox.

## Interview notes
- *Why not SMTP to SES, since the code already spoke SMTP?* It works, but it needs a long-lived IAM key turned into an SMTP password. That's a secret to store, rotate and possibly leak. The API with the task role has no secret at all, and its permission is narrow: one action on one identity.
- *Why a separate stack for one resource?* Lifecycles. The app stack is disposable, and we deleted it to save money. The SES identity carries DKIM keys published in someone's DNS. Tying it to a disposable stack would mean redoing DNS on every rebuild.
- *Why fail at startup rather than warn?* A warning in a log nobody reads becomes a customer who never gets their confirmation email. Refusing to start turns a silent product failure into a failed deploy, which the smoke test and alarms already catch.
