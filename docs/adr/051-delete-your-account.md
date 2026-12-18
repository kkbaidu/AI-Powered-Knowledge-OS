# ADR-051: Deleting your own account

Status: Accepted · Date: 2026-12-17

## Context
The privacy notice (ADR-050) had to say that accounts were deleted by hand on request, because the app had no way to do it. Organizations could already be deleted (ADR-049). An account is the other half: the person, not the team.

Most of an account already went with its `users` row:
- **Cascades:** sessions, sign-in and password-reset links, Google sign-in links, memberships. Through the memberships go the person's conversations and agent runs and triggers.
- **Set to null:** documents, agents, workspaces and Drive connections they created stay with the organization, which owns them, and stop naming the person.
- **One rule stops it on purpose.** `organizations.owner_id` is RESTRICT: an organization must always have someone accountable.

## Decision
- **`DELETE /auth/me`, confirmed by something only the person has:**
  - **An account with a password:** the password. A session left open on a shared screen can't delete the account.
  - **An account that only signs in with Google:** the email address typed out. There's no secret to ask for. Asking for a fresh Google sign-in would be stronger, and is noted below.
  - The check uses the sign-in limit per IP, so a password can't be guessed here faster than at sign-in. It runs the strict session check, as signing out everywhere does.
- **Refused while the person owns an organization, naming it:** "You own Harbour Legal. Delete it on the Team page first, then your account." Transferring ownership didn't exist yet, so deleting the organization was the only path. ADR-052 added the transfer, and the message now offers both.
- **One transaction, with the user row locked first.** Creating an organization takes a key-share lock on its owner's row. So an organization created at that moment either committed first, and is found by the ownership check, or waits and then fails on the missing owner. There is no window for an organization without an owner.
- **The organizations they were in record that they left** (`member.left`, with `accountDeleted: true`), with no name, since the account is gone; the audit view shows "A deleted account". Their own chain records `account.deleted`. Their account emails (password resets, confirmations) leave the outbox.
- **In the app:**
  - "Your account" in the menu, above Sign out.
  - On the create-organization screen, someone in no organization gets "Sign out or delete your account". Without that, the person this most applies to (they've just deleted their last organization) would have no way to reach it.
  - The same closed-until-asked section as deleting an organization.
- **`/auth/me` now says `emailSignIn`,** so the form asks for the right confirmation. It is not named `hasPassword`: the register test refuses any response that mentions "password" at all, as a guard against leaking password material. The test caught the first name, and it was right to.

## Results
- Integration tests (5 new):
  - the account and what is only theirs go, the organization's documents stay, the audit trail is recorded, and the old token is dead;
  - a wrong or missing password is refused;
  - Google-only accounts confirm with the email, in any case;
  - an owner is refused and the organization named, then allowed once it's deleted;
  - signing in is required.
- Totals: API 330 unit and 372 integration tests, web 74. Lint and typecheck are clean.
- In the browser, with a throwaway account:
  - the menu route, and the refusal naming the organization;
  - deleting the organization;
  - the no-organization route, a wrong password, then deletion, which lands on sign-in.
  Two layout flaws were found and fixed: the sign-in card's button rules stretched the buttons, and a shared field rule collapsed the input in a vertical form.

## Known limitations
- **Google-only accounts confirm with the typed email,** which proves intent, not identity. A fresh Google sign-in (OIDC `max_age=0`) before deleting would be stronger.
- ~~**No ownership transfer.**~~ Added in ADR-052.
- **Drive connections the person made stay with their workspace,** stopped until someone reconnects or disconnects them (ADR-043). Since ADR-059, the deletion also empties their token and revokes the Google grant, unless another connection uses the account.
- **Backups** hold the account for up to 30 days, as the privacy notice says.

## Interview notes
- *Why a password, when the person is already signed in?* Deleting an account is the one action that can't be undone and that someone else at your keyboard would most want to do. Re-checking the secret is what makes a stolen session not enough. GitHub and Google do the same for "danger zone" actions.
- *Why lock the user row?* A check-then-delete has a gap: an organization could be created between "do they own any?" and "delete them". The foreign key would then fail with a database error, not a sentence. Locking first makes the check and the delete one decision.
- *Why keep the documents they uploaded?* They belong to the organization. The team's contracts don't vanish because one person left. Only what was the person's own (conversations, agent runs, sessions) goes. Setting the uploader to null keeps the documents without keeping the person.
