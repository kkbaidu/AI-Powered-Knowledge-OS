# ADR-009: Workspaces

Status: Accepted · Date: 2026-12-08

## Context
A workspace is a space inside an organization that will hold documents and chats. It is the
last access boundary before content: organization, then workspace, then document. Search
and AI answers must respect it, so the rule has to be usable inside a SQL query.

## Who can do what

| | Who |
|---|---|
| See an organization-wide workspace | any member with `workspace.read` |
| See a private workspace | people added to it, and anyone with `workspace.manage` |
| Create | `workspace.create` (Owner, Admin) |
| Rename, archive, change visibility, add or remove people | `workspace.manage` (Owner, Admin) |

Endpoints live under `/api/v1/organizations/:organizationId/workspaces`: list, create, read,
update, and `/:workspaceId/members` to list, add (`PUT`) and remove people.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| One function, `visibleTo`, returns the rule as a SQL condition | Lists, lookups, and later search and AI retrieval share one rule, applied while rows are read and not afterwards | Every new content query has to include it |
| `workspace_members` references the organization **membership**, not the user | The database only accepts members of the same organization, and leaving the organization removes the person from its workspaces | `organization_id` is stored again on each row |
| `workspace.manage` sees private workspaces | A private workspace can never be left with nobody able to manage it | Private means hidden from colleagues, not from Owners and Admins. The web app must say so |
| No roles per workspace | Visibility decides what you can see; your organization role decides what you can do. One place to look | Someone cannot be an editor in one workspace and a viewer in another. Add a role column if that is needed |
| Names are not unique | A "name taken" error would reveal a private workspace | Two can look the same in a list |
| A hidden workspace gives the same 404 as an unknown one | Same reasoning as organizations (ADR-007) | Harder to debug |
| Archive, not delete | Reversible, and nothing is lost by accident | Real deletion is still needed, for example for legal requests |

## Known limitations
- Archiving is only a date for now. Uploads and chats must refuse archived workspaces once
  they exist.
- The list returns archived workspaces too and is not paginated.
- Making a workspace private hides it from everyone who was not added, with no warning.

## Interview notes
- **Why filter inside the query and not on the results?** Filtering afterwards reads data
  the user may not see, and one forgotten filter leaks it. It also breaks search: if the
  top 10 matches are all hidden, the user gets nothing even though allowed matches exist.
- **How do you make sure someone who leaves loses access everywhere?** Workspace access
  hangs off the membership row by a foreign key, so deleting the membership deletes it.
- **Why store `organization_id` twice?** It lets both foreign keys include the tenant, so a
  cross-tenant row cannot be stored. The keys also stop the two copies from disagreeing.
