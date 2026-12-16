# ADR-037: Joining Atlas from the web app

Status: Accepted · Date: 2026-12-16

## Context
The API could already register people, create organizations, manage members and send invitations (ADR-008, ADR-036). The web app could only sign in. So every new team needed the developer: a script to make the first account (`deploy/create-account.sh`), and a token passed on by hand for everyone after that. The first release (`docs/product/first-release.md`) starts with accounts that work without the developer.

## What it does
- **Sign up next to sign in.** One form, two modes, switched by a text link. Sign-up asks for a name, an email and a password of at least 12 characters (the API's rule, stated under the field), then signs in.
- **A first organization.** Signed in with none, a person sees one field: the organization's name. The API's slug is made from it and never shown. If it is taken, a 4-character ending is added once.
- **An organization menu** at the foot of the rail: your email, your organizations (switch between them; the last one opens next time), Team, New organization, and Sign out.
- **Team** (any member can open it):
  - People with their roles. Those with `member.manage_roles` change a role in place, and those with `member.remove` remove someone, but only for roles they could give themselves, and never on their own row.
  - Invite by email with a role (`member.invite`). The email goes through the outbox. The page also offers **Copy link**, because the API returns the token once, and email can fail or land in spam.
  - Pending invitations, with days left and who sent them, and Withdraw.
- **Opening an invitation link** (`APP_URL/#invitation=<token>`):
  - **Signed out:** the page looks the invitation up first, then says "Join Acme. Grace invited you as Member." with the invited address filled in, and opens on sign-up. "Create account and join" (or "Sign in and join") joins in the same step.
  - **Signed in as the invited address:** one screen, "Join Acme".
  - **Signed in as someone else:** it says both addresses and offers Switch account, instead of letting them try and fail.
  - **Used, withdrawn or expired:** it says so, and who can send a new one.
  - The link stays in the address bar until it's used or set aside, so a reload keeps it. Then it's removed with `history.replaceState`.
- **Two small API additions:**
  - `GET /organizations/:id/roles`: every role with its permissions, and `assignable`, whether the caller could give it. The invite form and role selects offer only those. The rule is the server's own (a role may not hold a permission you lack), so the page never offers what the server would refuse.
  - `POST /invitations/lookup {token}`: the organization, inviter, role, address and expiry of a pending invitation. It needs no sign-in.

## Decisions
| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Where the link's token is read | The fragment, by the page | A query string or a `/join/<token>` route | The fragment never reaches a server, so the token stays out of access logs, proxies and `Referer` (ADR-036). The page reads it and sends it in a POST body. |
| Showing the invitation before sign-in | An unauthenticated lookup | A generic "sign in to accept" | Knowing who invited you to what is what makes a stranger's email trustworthy, and filling in the address prevents the most likely mistake, signing up with another one. The token is 256 random bits, so the lookup can't be used to find invitations. Whoever holds it is the person it was emailed to, and can only accept it with that address. |
| Joining after sign-up | Accept in the same step | A second "Join" screen | The button already said "and join". A second click teaches nothing. If accepting fails, the invitation screen shows next and can say why. |
| Where Team lives | The organization menu | A fifth tab in the rail | Four tabs fill the 264px rail. Organization-wide things (people, switching, leaving) sit on the organization's name in most team products, so that's where people look. |
| Which roles are offered | Only `assignable` ones, from the API | All roles, and let the API refuse | Showing a choice that always fails is worse than not showing it. Asking the API keeps it correct for custom roles, with no copy of the rule in the browser. |
| The organization's slug | Made from the name, hidden | A "URL" field | Nothing in the web app shows the slug yet. Asking for it adds a decision people can't judge, at the moment they're deciding whether to use the product. |

## Known limitations
- **No email verification or password reset yet.** Accounts are active as soon as they're created. These are the next step.
- **Sign-up reveals whether an address is registered** ("An account with this email already exists"), as before (ADR-006). Verification will allow a neutral answer.
- **No leaving an organization, and no transferring ownership,** from the web app.
- **Changing your own role isn't offered.** The API allows an Owner to do it, but a misclick could lock you out.

## Interview notes
- *Why is the invitation token in the URL fragment?* Browsers never send the part after `#` to the server, so it doesn't end up in access logs, CDN logs or `Referer` headers. JavaScript on the page reads it and sends it in a request body, which is not logged.
- *Isn't an unauthenticated lookup a leak?* Only to someone holding the token. With 256 random bits, it can't be guessed or enumerated, so in practice that's the person it was emailed to. It shows nothing they can't act on, and accepting still requires signing in as the invited address.
- *How does the UI know which roles to offer?* It asks the server. The server computes `assignable` with the same rule it enforces on writes (a role's permissions must be a subset of yours). One rule in one place means custom roles work, and the UI can't drift from the API.
