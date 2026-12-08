# ADR-007: Organizations and access control

Status: Accepted · Date: 2026-12-08

## Context
Everything in Atlas belongs to an organization (the tenant), so creating one is the first
step of tenancy. The second is making sure a request only ever reaches an organization
the caller belongs to, and only does what their role allows. Invitations come next.

## Endpoints

All under `/api/v1/organizations`, all requiring a live session.

| Endpoint | Who | Result |
|---|---|---|
| `POST /` | any signed-in user | creates an organization, caller becomes Owner |
| `GET /` | any signed-in user | their own organizations, with their role in each |
| `GET /:organizationId` | any active member | the organization, their role and permissions |
| `PATCH /:organizationId` | `organization.update` | changes the name |

Creating one:

| | |
|---|---|
| Request | `{ "name": "Acme Inc", "slug": "acme-inc" }` with a Bearer access token |
| 201 | `{ organization: { id, name, slug, createdAt }, role: "Owner" }` |
| Errors | 401 not signed in or session revoked · 403 account not active · 409 `ORGANIZATION_SLUG_TAKEN` · 422 invalid body |

## Decisions: creation

| Decision | Why | Cost / when to change |
|---|---|---|
| One transaction: organization, default roles, Owner membership | A failure halfway would leave an organization nobody can manage, holding its slug forever | About a dozen small queries on one connection. Batch the role inserts if creation ever becomes frequent |
| The unique index decides who gets a slug (`ON CONFLICT DO NOTHING`) | "SELECT, then INSERT" lets two requests both see the slug as free | None; same pattern as registration |
| The owner is the authenticated caller, never a body field | Otherwise a client could create organizations in someone else's name | None |
| The owner also gets a membership row | Permission checks then have one path: membership, role, permissions. `owner_id` only records who is accountable | Two facts to keep in step: ownership transfer must update both in one transaction |
| The client sends the slug | Deriving it from the name fails for names with no Latin letters, and silent suffixes (`acme-2`) surprise people | The form has to suggest one |

## Decisions: access control

Every organization route runs the same chain:
`requireAuth` (who are you) → `requireMembership` (do you belong here) →
`requirePermission` (may you do this) → `validate` → handler.

| Decision | Why | Cost / when to change |
|---|---|---|
| Not a member means 404, the same as an unknown or malformed id | A 403 would confirm that the organization exists | Slightly harder to debug. A suspended member gets 403, since the organization is no secret to them |
| Membership and permissions are read from Postgres on every request, not stored in the JWT | Removing or demoting someone takes effect on their next request, not up to 15 minutes later | One indexed query per request. Cache in Redis with explicit invalidation if it shows up in profiling |
| Session-checked auth on every organization route | Tenant data should not stay open to a logged-out or suspended user | One more indexed read per request |
| Check permissions, never role names | Roles are per-organization data that can be edited; code that asks "is this an Admin?" would ignore those edits | None |
| Handlers take the id from `getMembership(res)`, not `req.params` | That id has been proven to belong to the caller. Forgetting the middleware gives a 500, not open access | A convention: nothing stops a handler reading `req.params` directly |
| The slug cannot be changed | It would break saved links | Needs redirects if it is ever wanted |

**Alternative considered: Postgres row-level security.** The database would filter rows by
tenant even if a query forgot to. It is a strong second layer, but the tenant id has to be
set per transaction on pooled connections, and table owners bypass it by default. Revisit
it when documents arrive, where one missed filter would leak real content.

## Known limitations
- No cap on organizations per user, so one account could claim many slugs. Add a per-user
  rate limit or quota before public launch.
- No reserved slugs (`admin`, `api`, `login`). Needed before slugs appear in web app URLs.
- A 409 reveals that a slug exists. Accepted: slugs are public identifiers.

- `GET /` is not paginated. Fine while people belong to a handful of organizations.
- Creating, renaming and access refusals are not written to an audit log yet.

## Interview notes
- **How do you know tenants are isolated?** A test signs in as the Owner of one
  organization and tries to read and rename another: both give 404 and nothing changes.
  Removing the user condition from the membership query makes that test fail.
- **Why not put roles in the JWT?** It saves a query, but a removed member keeps access
  until the token expires, and a user with several organizations needs several role sets.
- **401, 403 or 404?** 401: we do not know who you are. 403: you belong here but may not
  do this. 404: as far as you are concerned, it does not exist.
- **What breaks without the transaction?** The organization row commits first. If role
  provisioning then fails, it has no roles and no members, and a retry gets a 409.
- **How is the rollback tested?** The test deletes a permission inside an outer transaction
  so provisioning fails, checks the organization row is gone, then rolls everything back.
  The inner transaction runs as a savepoint, so the shared data is never changed.
- **What happens when two requests want the same slug?** The second insert waits on the
  first's uncommitted index entry. If the first commits, the second gets a conflict (409);
  if it rolls back, the second succeeds.
