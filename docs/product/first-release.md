# Atlas, first release for real users: "Answers you can prove"

Status: Proposed · Date: 2026-12-16 · Decides: what to build next, and in what order

## Who it's for
Teams of 5 to 50 people whose answers have to be right, and checkable:
- **Consulting and agency teams:** "What did we agree with this client about change requests?" Answered from contracts and statements of work.
- **Operations and compliance in fintech and healthcare operations:** "What's our procedure when a customer disputes a payment?" Answered from policies and SOPs, with the exact clause.
- **Small legal teams:** "Which of our NDAs allow disclosure to affiliates?" Answered across many similar documents.

The person who buys it is an operations or compliance lead. The people who use it daily are everyone who asks that lead questions. The question they ask before trusting it: *"Can I see exactly where it says that, and is it only showing people what they're allowed to see?"*

## Why they'd pick Atlas
| Alternative | Where it falls short for this team | Where Atlas wins |
|---|---|---|
| ChatGPT or Claude projects | Upload files per chat or project. Citations are loose. No roles on documents. No audit trail. | Workspaces with roles, citations down to the passage, an audit log |
| Notion AI, Confluence AI | Only knows what's in that tool | Works on the files the team already has |
| Glean, Guru | Built and priced for large companies, with long rollouts | Self-serve, useful in an afternoon |
| Microsoft Copilot | Tied to Microsoft 365, and hard to know what it read | Shows its sources, and says when the answer isn't in the documents |

**The positioning:** every answer comes with proof, and only from documents the asker may see.

## What Atlas already has
- Organizations, workspaces, roles and invitations, with tenant isolation tested in CI.
- Upload of PDF, DOCX, TXT and Markdown; extraction, chunking, embeddings; hybrid search (meaning plus keywords).
- Streaming chat with citations, and a source panel.
- An evaluation of retrieval and answers.
- Agents with tools, human approval, and triggers on new documents.
- An append-only, hash-chained audit log with an admin view.
- A production deployment design, CI and CD, backups and a restore drill. It isn't running now (ADR-035).

## What stops a real team from using it
1. **Accounts:** no password reset, no email verification, no Google sign-in, and invitations aren't emailed. Nobody can join or recover an account without the developer.
2. **Proof:** a citation points at a chunk, not at the place in the document. There's no page view with the passage highlighted, and no check that each sentence is backed by what it cites.
3. **Honesty:** no clear "this isn't in your documents" answer, so a gap can look like an answer.
4. **Feedback:** no way to flag a wrong answer, so quality can't be seen or improved after launch.
5. **Getting documents in:** upload by hand only. Teams keep their files in Google Drive or SharePoint, and change them.

## Proposed first release, in build order
| # | Feature | What the user gets | Size |
|---|---|---|---|
| 1 | **Accounts that work without us:** email (invitations, verification, password reset), Google sign-in | Sign up, invite the team and recover access, alone | Medium |
| 2 | **Open the source at the passage:** a document viewer that opens the cited page with the passage highlighted (PDF and DOCX) | "Show me where it says that", in one click | Medium |
| 3 | **Grounded answers or none:** check each sentence against its citations; answer "not found in your documents" when the sources don't support it, and say which workspaces were searched | No confident answer without support | Medium |
| 4 | **Feedback and a quality view:** a thumbs up or down, and a flag with a reason on each answer; an admin page of flagged answers and of questions the documents couldn't answer | The team sees what's wrong and which documents to add | Small |
| 5 | **Google Drive connector:** connect a folder to a workspace; new and changed files sync and re-index, and removed files disappear | Documents stay current without uploading | Large |

1 and 2 are needed before anyone else uses it. 3 and 4 make it trustworthy, and are what sets it apart. 5 is what keeps it in daily use.

## Not in this release
Billing and plans, SAML SSO, Slack and Teams apps, SharePoint and Notion connectors, mobile. Each is real work, and none is needed for the first ten teams. (Scanned documents were on this list; the first Drive sync showed teams need them, and ADR-048 added them.)

## How we'll know it works
- A new team signs up, invites someone and gets a cited answer in under 10 minutes, without help.
- At least 90% of answers in the evaluation set have every sentence supported by a citation. Questions with no answer in the documents get "not found", not a guess.
- Fewer than 1 in 10 answers is flagged in the first month of use.

## Open questions for the owner
- **Email provider:** Amazon SES fits the existing AWS setup; Resend is quicker to start with locally.
- **Google sign-in:** needs a Google Cloud OAuth client, which only the owner can create.
- **Connector:** is Google Drive the right first one, or is it SharePoint for the teams you have in mind?
