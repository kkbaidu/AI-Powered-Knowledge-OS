# ADR-008: Invitations

Status: Accepted · Date: 2026-12-08

## Context
An organization needs a way to add people. Adding a user directly by email would skip
their consent and reveal who has an account. Atlas cannot send email yet.

## Flow
1. Someone with `member.invite` invites an address with a role. The API returns a token
   once, and the inviter passes it on as a link.
2. The invited person signs in (or registers) with that address.
3. They send the token to `POST /api/v1/invitations/accept` and become a member.

| Endpoint | Who |
|---|---|
| `POST /organizations/:organizationId/invitations` | `member.invite` |
| `GET /organizations/:organizationId/invitations` | `member.invite` |
| `DELETE /organizations/:organizationId/invitations/:invitationId` | `member.invite` |
| `POST /invitations/accept` | the signed-in person with the invited address |

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Token is 256 random bits, stored only as a SHA-256 hash | Same reasoning as refresh tokens (ADR-006): a leaked database contains no usable links | A lost link cannot be shown again; invite again instead |
| Accepting needs the token **and** an account with the invited address | A forwarded or leaked link is useless to anyone else who is signed in | See the first limitation |
| Accepting deletes the row (`DELETE ... RETURNING`) | Single use in one atomic statement: only one request can get the row back | No history of past invitations; that belongs in an audit log |
| The inviter must still be allowed to give that role when it is accepted | Otherwise someone about to be removed could invite a second account of their own and come back with it | An honest invitation also stops working if the inviter leaves; someone else has to resend it |
| You cannot invite someone to a role above your own | Same rule as changing roles (ADR-007) | None |
| Inviting never checks whether the address has an account | Otherwise the endpoint would reveal who is registered | None |
| One pending invitation per address; inviting again replaces it | The old link stops working, so there is only ever one to reason about | None |
| Unknown, expired, used and revoked all give `INVITATION_INVALID` | The holder can do the same thing in every case: ask for a new one | Slightly less helpful message |
| The token travels in the request body | URLs end up in logs and browser history | The web app should read it from the link's `#fragment`, which browsers do not send to servers |

## Known limitations
- Emails are not verified yet. If the invited address has no account, anyone holding the
  link could register that address and accept. Email verification closes this.
- The inviter delivers the link by hand until Atlas can send email.
- Expired rows stay until the same address is invited again. Add them to the planned
  expired-session cleanup job.
- No limit on pending invitations per organization.

## Interview notes
- **What if the link leaks?** The holder also needs an account with the invited address,
  it expires after 7 days, it works once, and it can be revoked.
- **What if an Admin invites a friend and is then fired?** The invitation stops working,
  because the inviter's access is checked again on accept.
- **Two accepts arrive together?** Both take the organization lock in turn. The first
  deletes the row; the second finds nothing and gets a 404.
- **Why lock the organization before the invitation?** Creating an invitation does it in
  that order. If accepting did the reverse, each could hold what the other needs: a deadlock.
