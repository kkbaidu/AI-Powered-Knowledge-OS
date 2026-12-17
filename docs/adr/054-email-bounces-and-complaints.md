# ADR-054: Bounces and complaints

Status: Accepted · Date: 2026-12-17

## Context
Atlas sends email through Amazon SES (ADR-047), but never heard back. An invitation to a mistyped address bounced, and the inviter never knew: they saw "invited" for seven days. Worse, the outbox would send again to the same dead address on the next invitation or password reset.

SES watches each account's bounce and complaint rates. It puts an account under review at about 5% bounces or 0.1% complaints, and can pause its sending. For Atlas, a paused SES account means nobody can confirm an account, reset a password or join a team.

## Decision
- **SES → SNS → SQS, and the worker polls the queue.**
  - The domain's configuration set publishes bounce and complaint events to an SNS topic. An SQS queue subscribes with raw delivery, so each message is one SES event.
  - The worker long-polls the queue every 15 seconds, waiting up to 10 seconds per round. That's about 4 requests a minute, inside SQS's free tier.
  - Not an HTTPS webhook on the API. SNS can post to one, but then the API must accept unauthenticated requests from the internet, verify SNS signatures and confirm subscriptions. Polling a queue with the worker's own role has nothing to forge and no public endpoint. A paused app also loses nothing: the queue keeps events for 14 days.
- **Only permanent bounces and complaints suppress.**
  - A permanent bounce means the address doesn't exist, so mailing it again only hurts.
  - A transient bounce (a full mailbox, a server briefly down) is SES's to retry, and is ignored.
  - A complaint (the person pressed "spam") means they must not be mailed again, whatever kind of email it was.
  - When an address has both, the complaint wins.
- **`email_suppressions` holds the addresses,** keyed by lowercase address, with the reason and what the receiving server said. Saving the same event twice changes nothing, because SQS delivers at least once.
- **The outbox checks it before every send.** A suppressed email is marked failed, with the reason ("Not sent: this address bounced"), its body is cleared as usual, and it never reaches SES. That is what protects the account's reputation.
- **SES's own suppression list is on too,** on the configuration set, for bounces and complaints. It is belt and braces: if Atlas's list ever missed an address, SES still wouldn't send.
- **The inviter is told where they'll look.** The invitation list carries `undeliverable`, and the Team page says it under the address:
  - **bounce:** "This address doesn't exist, so the email couldn't be delivered. Check the spelling."
  - **complaint:** "Invite them again and send the new link yourself." Inviting again shows a link to copy.
- **A message is deleted from the queue only after its addresses are saved.**
  - If the database is away, the message comes back after two minutes.
  - After ten failed tries, it moves to a dead-letter queue to read by hand.
  - A body that isn't JSON is dropped with a warning, because retrying can't fix it.
- **Least privilege:**
  - Only the worker may read the queue: `sqs:ReceiveMessage` and `sqs:DeleteMessage` on that one queue.
  - Only SES, from this account and this configuration set, may publish to the topic.
  - The queues are encrypted (SQS-managed) and refuse plain HTTP.
- **The queue lives in `AtlasMail`, not the app stack.** The app stack is deleted and rebuilt (ADR-035); the mail stack isn't. The app finds the queue by its fixed name, not a cross-stack export, so rebuilding the app never touches it.
- **Locally nothing changes.** Mailpit never bounces, and without `EMAIL_EVENTS_QUEUE_URL` the worker doesn't poll.

## Results
- Unit tests (6): reading SES events. A permanent bounce is lowercased and keeps the server's words. Transient and undetermined bounces are ignored. A complaint keeps its type. Identity-notification shapes are read too. Deliveries and junk are ignored.
- Integration tests (5):
  - reading a queue saves the right addresses and deletes every message;
  - a message that couldn't be saved stays;
  - a complaint outranks a bounce, and repeats change nothing;
  - the outbox never hands a suppressed address to the mailer;
  - the invitation list marks a bounced address.
- Infra tests (2):
  - the configuration set, its suppression and event destination, the raw subscription, the encrypted queue with its dead-letter queue, and the topic policy scoped to SES;
  - only the worker may read, only those two actions, only that queue.
- Totals: API 337 unit and 387 integration tests, web 75, infra 38. Lint, typecheck and the web build are clean.
- In the browser, against a scratch database: the Team page marks an invitation to a bounced address and one to an address that complained, each with its own advice.

## Going live
- Re-run `deploy/set-execution-policy.sh`. The deploy policy now names SQS; SNS and SES were already there.
- `cdk deploy AtlasMail` creates the configuration set, the topic and the queues alongside the identity. Deploy it before the app, so the queue exists when the worker starts. If it doesn't, the worker only logs the error and keeps trying.
- Migration `0023_email_suppressions` runs with the release task, as every migration does.

## Known limitations
- **No way to lift a suppression in the app.** If someone's mailbox comes back, or a complaint was a mistake, it takes a row deleted by hand, and the address removed from SES's suppression list. Rare at pilot scale.
- **Sign-up and password reset don't say an address is suppressed.** The person sees "check your email" and nothing arrives. Saying so on those public forms would also tell anyone which addresses bounce, so it's left out for now.
- **No alarm on the dead-letter queue.** A message there needs a person to look. The monitoring stack (ADR-030) could alarm on its depth.
- **Delivery events aren't recorded.** "Sent" still means SES accepted the email, not that it arrived.

## Interview notes
- *Why a queue rather than a webhook?* The webhook is the usual tutorial answer. It also means a public endpoint, signature verification, subscription confirmation, and losing events whenever the API is down. A queue turns a push into a pull: the worker reads at its own pace, with its own role, and nothing outside can call in. The cost is a few seconds of delay, which doesn't matter for bounces.
- *Why keep your own list when SES has one?* SES's list stops the send, but Atlas can't show it to the person who needs to act: the admin who mistyped the address. Our list drives the product (the warning on the invitation) and the outbox, and SES's catches anything ours missed. It also covers a future switch to another provider.
- *Why don't transient bounces count?* A full mailbox today is a working one tomorrow. Suppressing it would silently cut someone off from password resets. Only bounces that say the address doesn't exist, and explicit complaints, are permanent facts.
