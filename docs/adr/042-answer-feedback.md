# ADR-042: Feedback on answers, and a quality page for admins

Status: Accepted · Date: 2026-12-16

## Context
Feature 3 (ADR-041) checks each answer against its sources, but a checker is a model, and a document can be wrong or out of date while an answer quotes it faithfully. Only the people using Atlas know when an answer was wrong. Without a way to say so, the team can't see quality after launch, and can't tell which documents to fix or add.

The first release's promise (`docs/product/first-release.md`, feature 4):
- a thumbs up or down on each answer, and a flag with a reason;
- an admin page of flagged answers, and of questions the documents couldn't answer.

The success measure for the release is "fewer than 1 in 10 answers flagged in the first month". This page is where that number is read.

## What it does
- **Under every finished answer**, next to Copy: a thumbs up and a thumbs down.
  - A thumbs down is saved with one click. Then a small form asks why, offering reasons that depend on the answer:
    - for an answer: Wrong, Not in the sources, Incomplete, Out of date, Something else;
    - for a "not found": It's in our documents, Something else.
  - The form also takes an optional note ("What should it have said?" or "Which document has it?"), and says plainly: *your admins see this question and answer, but not who flagged it*.
  - Pressing a pressed thumb takes the rating back. "Flagged · Out of date" beside the thumbs reopens the form to change the reason.
- **Answer quality**, in the organization menu for roles with the new `quality.read` permission (Owner and Admin):
  - a period: the last 7, 30 or 90 days;
  - a summary line: answers, flagged (with the share), marked good, not found;
  - **Flagged answers**, newest first: the question, the reason, when, how the answer stood against its sources, the note, the documents it cited, and the answer itself behind "Show the answer";
  - **Questions your documents couldn't answer**: every "not found" answer in the period, grouped by question (case, spacing and closing punctuation ignored), most asked first, with how many times, when, and where it searched.
- **API:**
  - `PUT` and `DELETE /organizations/:id/conversations/:id/messages/:id/feedback`;
  - `feedback` on each message in a conversation;
  - `GET /organizations/:id/quality?days=7|30|90`.
- **Data:** `answer_feedback` (migration `0018`), one row per answer, keyed by the message:
  - rating `up` or `down`;
  - an optional reason (an enum) and comment;
  - a check constraint that only a `down` carries a reason or comment.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Thumbs and flag | One control: thumbs down *is* the flag; the reason is asked after | A separate flag button; a reason required before saving | Two ways to say "bad" splits the signal. Requiring a reason first loses most flags: one click must be enough, and the reason is a bonus. |
| One rating per answer | Primary key on the message; rating again replaces it | A row per rating event; a user column | A conversation has exactly one reader (conversations are private), so an answer has one rater. Replacing keeps the counts honest; history of changed minds isn't worth storing. |
| Privacy | Flagging shares the question and answer with admins, without a name; unanswered questions are shown without names | Show who asked; show nothing from private conversations | Conversations are private, so sharing must be the person's act, and the form says what is shared. Names would discourage honest flags and aren't needed to fix a document. Unanswered questions are the gap list the release promised; who asked doesn't change what document to add. |
| Who sees the page | New `quality.read`, Owner and Admin | Reuse `audit.read` or `workspace.manage` | It is a different job (content quality, not security), and a future "Knowledge manager" role may want it without the audit log. The release task's existing role sync gives it to existing organizations. |
| Where unanswered questions come from | Answers saved with grounding `not_found` (ADR-041) | A separate log of questions | The verdict is already saved with its searched workspaces, so there is one source of truth. Deleting a conversation removes it from the page too. |
| Grouping questions | Normalised text (case, spaces, trailing `?.!`), in the API | Embedding similarity; no grouping | Exact repeats are the common case and need no model. Grouping near-duplicates by meaning is a later improvement if the list gets long. |
| Deleting a conversation | Deletes its feedback (cascade) | Keep flags as a separate copy | A flag must not outlive what it is about, and the person deleting expects it gone. The cost is that quality numbers can fall when people tidy up. |
| Documents on a flagged answer | Names of the cited documents the admin can see now | All cited documents | The same visibility rule as everything else (`visibleTo`); a deleted document drops out. |
| Form placement | Inline under the answer | A modal | Nothing needs protecting or interrupting; the answer stays in view while you say what's wrong with it. |
| Thumb state | Shown only after the API saves it | Optimistic update | A rating that silently failed to save would mislead the admin page. The save takes well under a second. |

## Results
- **Unit tests:** grouping and normalising questions; reasons per verdict; the share shown ("under 1%" rather than 0% when there are some); relative times.
- **Integration tests:**
  - one rating per answer, replaced and then taken back;
  - a flag without a reason; a reason refused on a thumbs up, by both the API and the database;
  - only finished answers in your own conversation can be rated;
  - the page is for Owners and Admins only;
  - the summary counts, the flagged list with its question and cited document, and grouped unanswered questions;
  - another organization's answers never appear, and no user ID or email appears in the report;
  - a deleted conversation's flag disappears.
- **In the browser** (local, test account): flagged an answer with a reason and note, flagged a "not found" answer, and read both on the page with the grouped unanswered question. Checked at desktop and phone width, in dark and light mode.
- **Found and fixed along the way:**
  - The answer action buttons were 30px on phones, below the 44px touch size in DESIGN.md. Copy had the same problem.
  - Choosing Team or Answer quality from the organization menu left the phone drawer open over the page.
  - A chat integration test read saved messages without `ORDER BY`. It passed by luck until rows were deleted nearby; it now sorts by time.

## Known limitations
- **Feedback is only from the asker.** Shared conversations don't exist yet; when they do, ratings need a user column and a rater per row.
- **No notifications.** Admins see flags when they open the page. A weekly email summary would reuse the email outbox (ADR-036).
- **The lists show the latest 50.** Enough for the first teams; paging is a straightforward later step.
- **No "resolved" state.** An admin can't mark a flag as handled yet. Today the flag ages out of the period. Adding a status is the natural next step once teams use it.
- **Grouping is by wording, not meaning.** "Parental leave?" and "How long is maternity leave?" are listed separately.

## Interview notes
- *Why not require a reason?* Every required field costs answers. The thumb is the signal that matters for the release metric; the reason helps triage. Saving on the first click, then asking, gets both.
- *Isn't showing private questions to admins a privacy problem?* That's why it's designed in two halves. Flagged answers are shared by the person's own act, and the form says what is shared. Unanswered questions are shown without names, and only to Owners and Admins. Deleting a conversation removes both.
- *How does this connect to grounding?* Each flagged answer shows how it stood against its sources. A flag on a *grounded* answer points at the document (out of date, or wrong); a flag on a *partial* or *not found* answer points at the AI or at missing documents. That split tells an admin what to fix.
- *How would you scale the report?* The queries filter by organization and a time window and read at most 50 flags and 500 not-found answers. At much larger volumes I'd keep daily counts in a rollup table and page the lists with a cursor, as the audit log does.
