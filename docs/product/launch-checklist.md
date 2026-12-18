# Launch checklist: the first pilot teams

Status: Open · Date: 2026-12-17 · For: the first release (`first-release.md`)

All five features of the first release are built and merged. This list is what stands between that and a team using Atlas without us. Each item says who does it.
- **Owner:** needs your accounts or a decision.
- **Code:** a change in this repository.

Today, nothing in the code blocks a launch. What's left is setup that needs your accounts, and a few decisions.

## 1. Email (Amazon SES)

The code is done (ADR-047): the worker sends through SES's API with its own role, and production refuses to start without real email settings. What's left:

| | Item | Who | Notes |
|---|---|---|---|
| ☐ | Choose the sending domain and set `mailDomain` and `mailFrom` in `infra/cdk.json` | Owner | A domain you can add DNS records to, e.g. `no-reply@yourdomain.com`. Synth stops until they're set. |
| ☐ | Re-run `deploy/set-execution-policy.sh` as an administrator | Owner | Adds SES and SQS to what a deploy may create (ADR-032, ADR-054). |
| ☐ | `cdk deploy AtlasMail` once, and add its three DKIM CNAMEs at your DNS provider. SPF and DMARC records are good practice too | Owner | SES verifies the domain within about an hour of the records resolving. The identity is kept even if stacks are deleted. The same stack creates the bounce queue (ADR-054), so deploy it before the app. |
| ☐ | Request SES production access in the SES console | Owner | Until then SES only sends to verified addresses, 200 a day. AWS usually answers within a day. Ask early. |
| ☑ | Handle bounces and complaints | Code | SES reports them to a queue the worker reads; those addresses aren't mailed again, and the Team page marks the invitation (ADR-054). |

## 2. Google (sign-in, Drive and Calendar)

| | Item | Who | Notes |
|---|---|---|---|
| ☐ | Store the Google client and make the connector key: `deploy/set-google-oauth.sh` | Owner | ADR-045. It prints the redirect URIs. |
| ☐ | In Google Cloud, register all three redirect URIs for the production address, enable the Google Drive API and the Google Calendar API, and add the `drive.readonly` and `calendar.app.created` scopes to the consent screen | Owner | A missing URI gives `redirect_uri_mismatch`. If an API is off, Atlas says so when someone uses it. Enable them in the project that owns the OAuth client: another project doesn't count. |
| ☐ | Add each pilot user to the consent screen's test users | Owner | Until Google verifies the app, only test users can connect Drive or Calendar (up to 100), and their access lasts 7 days before reconnecting (ADR-043). |
| ☐ | Set `"google": true` in `infra/cdk.json` | Code | Only after the secrets exist, or the API and worker can't start. |
| ☐ | Apply for Google's verification of `drive.readonly` and `calendar.app.created` | Owner | Needed past 100 users. It takes weeks, and `drive.readonly` includes a yearly security assessment. Start it before you need it. The Data Access page shows whether Google counts the Calendar scope as sensitive (ADR-058). |

## 3. Deploy

| | Item | Who | Notes |
|---|---|---|---|
| ☐ | Decide the budget. Running costs about $3.25 a day (about $100 a month); the account's budget is $15 a month | Owner | ADR-035. Pausing overnight (ADR-034) brings it to about $1.35 a day. Raise the budget alert first, so the first week doesn't page you. |
| ☐ | Run **Deploy to AWS** with the current image tag | Owner | About 20 minutes from nothing (ADR-035). Migrations run before traffic. The read-only smoke test runs after. |
| ☐ | Subscribe your email to the `atlas-alarms` topic and confirm it | Owner | The topic is new after the shutdown (ADR-030). |
| ☐ | Decide about the old data: restore `atlas-before-shutdown-20261216`, or start empty | Owner | Restoring is the restore drill's procedure (ADR-033). Starting empty is simpler; the old data is one test organization. |
| ☐ | Custom domain, or keep `*.cloudfront.net` | Owner | A domain needs a certificate in us-east-1 and changes the Google redirect URIs. The CloudFront address works, but looks unfinished to a buyer. |

## 4. Before the first team

| | Item | Who | Notes |
|---|---|---|---|
| ☐ | Run the launch check against a local production build, or a staging stack: `node deploy/launch-check.mjs <base>` | Owner | ADR-046. It needs Mailpit, so it can't run against production itself. |
| ☐ | Walk the journey once on production, with a real inbox: sign up, confirm, invite a second address, upload, ask, open the source, flag an answer | Owner | This is the first release's measure: a new team gets a cited answer in under 10 minutes, without help. Time it. |
| ☐ | Connect a Drive folder of real documents, with a mix of PDFs, Word files, slide decks, spreadsheets and Google's own Docs, Sheets and Slides | Owner | Scanned pages are read from their images, up to 100 pages a document (ADR-048). Include a scan, and check its citations open on the right page. |
| ☐ | Add a timetable's dates to Google Calendar, then disconnect it under Your account | Owner | Shows the Calendar API, scope and redirect URI are right (ADR-058). If the same Google account is connected to Drive, check Drive still syncs afterwards (ADR-059). |
| ☑ | A privacy notice and terms of use, linked from sign-up | Code | `/privacy` and `/terms`, written from what the system does (ADR-050). |
| ☐ | Fill in who runs Atlas and a contact address in `apps/web/src/lib/legal.ts`, and have both pages reviewed | Owner | Until both are set, the pages say they're a draft. A lawyer's review is worth it before paying customers. |
| ☐ | Confirm the Gemini API key's Google Cloud project has billing turned on | Owner | The privacy notice says Gemini is used as a paid service, under which Google doesn't use the content to improve its products. On the free tier that isn't true, and the notice would be wrong. |
| ☑ | A way to delete an organization and its data | Code | The Owner deletes it on the Team page by typing its name (ADR-049). Gone from the app at once; files leave backups within 30 days. The audit log keeps a record of the deletion: say so in the privacy notice. |

## 5. After launch, weekly

- Read the quality page (ADR-042): flagged answers, and questions the documents couldn't answer. The target is fewer than 1 in 10 answers flagged in the first month.
- Check the alarms and the dashboard (ADR-030).
- Run the evaluation after any change to retrieval or prompts.
- Run the restore drill monthly (ADR-033).

## Known gaps pilots will notice
SharePoint, billing, and SAML sign-in. All are outside the first release on purpose (`first-release.md`, "Not in this release"). Scanned PDFs, also on that list at first, are now read (ADR-048), and so are slide decks (ADR-060) and spreadsheets (ADR-061), with totals worked out over every row (ADR-062).
