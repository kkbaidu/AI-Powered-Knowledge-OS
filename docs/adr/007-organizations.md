# ADR-007: Organizations

Status: Accepted · Date: 2026-12-08

## Context
Everything in Atlas belongs to an organization (the tenant), so creating one is the first
step of tenancy. This ADR covers `POST /api/v1/organizations`. Membership checks,
permission checks and invitations come next and will extend it.

## Endpoint

| | |
|---|---|
| Request | `{ "name": "Acme Inc", "slug": "acme-inc" }` with a Bearer access token |
| 201 | `{ organization: { id, name, slug, createdAt }, role: "Owner" }` |
| Errors | 401 not signed in or session revoked · 403 account not active · 409 `ORGANIZATION_SLUG_TAKEN` · 422 invalid body |

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| One transaction: organization, default roles, Owner membership | A failure halfway would leave an organization nobody can manage, holding its slug forever | About a dozen small queries on one connection. Batch the role inserts if creation ever becomes frequent |
| The unique index decides who gets a slug (`ON CONFLICT DO NOTHING`) | "SELECT, then INSERT" lets two requests both see the slug as free | None; same pattern as registration |
| The owner is the authenticated caller, never a body field | Otherwise a client could create organizations in someone else's name | None |
| The owner also gets a membership row | Permission checks then have one path: membership, role, permissions. `owner_id` only records who is accountable | Two facts to keep in step: ownership transfer must update both in one transaction |
| Session-checked auth (`checkSession: true`) | A rare, lasting write; a logged-out or suspended user is refused at once | One indexed read per request |
| The client sends the slug | Deriving it from the name fails for names with no Latin letters, and silent suffixes (`acme-2`) surprise people | The form has to suggest one |

## Known limitations
- No cap on organizations per user, so one account could claim many slugs. Add a per-user
  rate limit or quota before public launch.
- No reserved slugs (`admin`, `api`, `login`). Needed before slugs appear in web app URLs.
- A 409 reveals that a slug exists. Accepted: slugs are public identifiers.

## Interview notes
- **What breaks without the transaction?** The organization row commits first. If role
  provisioning then fails, it has no roles and no members, and a retry gets a 409.
- **How is the rollback tested?** The test deletes a permission inside an outer transaction
  so provisioning fails, checks the organization row is gone, then rolls everything back.
  The inner transaction runs as a savepoint, so the shared data is never changed.
- **What happens when two requests want the same slug?** The second insert waits on the
  first's uncommitted index entry. If the first commits, the second gets a conflict (409);
  if it rolls back, the second succeeds.
