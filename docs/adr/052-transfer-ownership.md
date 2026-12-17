# ADR-052: Handing an organization to someone else

Status: Accepted · Date: 2026-12-17

## Context
Every organization has one accountable person: `organizations.owner_id`. The row is protected:
- it can't be demoted or removed;
- the person can't delete their account while they hold it (ADR-051).

Until now there was no way to pass it on. An owner who wanted to leave a team that should carry on had only one route: delete the organization. That's the wrong answer for a pilot team whose admin changes jobs.

The Owner *role* and `owner_id` are different things. An owner can give the Owner role to someone else (it holds no permission they lack), so several people can be Owners. Only one of them is the accountable owner.

## Decision
- **`PUT /organizations/:id/owner { userId }`,** allowed only for the person in `owner_id`.
  - Holding the Owner role isn't enough (`NOT_THE_OWNER`, 403). Otherwise a co-Owner could take the organization from the person accountable for it.
  - The check runs in the service, under the organization's lock, like every member change, not in middleware.
- **The new owner is an active member with an active account,** and becomes an Owner.
- **The previous owner becomes an Admin,** not an Owner:
  - If they kept the Owner role, they could still delete the organization they just handed over, which is the opposite of handing it over.
  - Admin keeps them useful.
  - The new owner can raise them back to Owner in one change if both should be.
- **One transaction, two locks, in this order:**
  1. **The organization row** (`FOR NO KEY UPDATE`, shared with role changes and removals), so transfers and member changes run one at a time.
  2. **The new owner's user row** (`FOR KEY SHARE`). That is the lock the foreign key would take anyway, taken early so a race ends in a sentence, not a constraint error:
     - if their account deletion is already under way, the transfer waits, then finds no member (`MEMBER_NOT_FOUND`);
     - if the deletion starts later, it waits, then finds the organization they now own and refuses (ADR-051).
- **Audit:** one event, `organization.ownership_transferred`, naming the new owner as its subject, with both role changes in its metadata. The log reads "Olu made Mina the owner".
- **`GET /members` says who the owner is** (`owner: true`). The Team page uses it to:
  - mark them "Owns the organization";
  - stop offering role or remove controls on their row, which the API would refuse anyway;
  - show the transfer section only to them.
- **In the app:** a closed-until-asked section above "Delete organization": choose a person, then one button that says what happens ("Make Mina Member the owner").
  - It doesn't ask for the name to be typed, as deletion does. Nothing is lost, and the new owner can hand it back.
  - Typing is for what can't be undone.
- **Copy updated wherever it said "delete it first"** (the account-deletion refusal, the account page, the privacy notice): it now offers both.

## Results
- Integration tests (5 new):
  - the full transfer: roles, `owner_id`, the audit event, the new owner protected, the old owner free to leave;
  - a co-Owner and an Admin refused;
  - yourself, a non-member, a suspended member, a suspended account and a bad id refused;
  - an owner who couldn't delete their account can after handing over;
  - an outsider gets 404.
- Totals: API 330 unit and 377 integration tests, web 75. Lint and typecheck are clean.
- In the browser, with a seeded owner and member, everything updated without a reload:
  - the section, the form and the transfer;
  - the roles swapped on the page and the rail;
  - the controls hidden on the new owner's row;
  - the audit line.

## Known limitations
- **No acceptance step.** The new owner is made owner at once and told nothing; there is no email yet. GitHub asks the receiving side to accept. That matters more across companies than inside one team.
- **Only within the organization.** You can't hand it to someone who isn't a member; invite them first.
- **The owner's Drive connections and billing contact don't move.** There's no billing yet, and Drive connections stay with the person who connected them (ADR-043).

## Interview notes
- *Why separate `owner_id` from the Owner role?* Roles are about permissions and can be shared. Accountability has to be one person, whom the system can always name: who gets told, who can delete everything, whose account can't simply disappear. A column with a RESTRICT foreign key enforces "exactly one" better than counting rows with a role.
- *Why demote the previous owner?* A handover that leaves the old owner able to delete the organization isn't a handover. Admin is the strongest role that can't destroy it.
- *Why lock the new owner's user row?* The foreign key check takes a key-share lock at the end anyway. Taking it at the start turns a race with account deletion into a clear refusal on either side, instead of a 500 from a constraint violation.
