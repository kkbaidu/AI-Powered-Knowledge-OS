# ADR-059: Ending Google access

Status: Accepted · Date: 2026-12-18

## Context
Atlas holds a Google refresh token in two places: a Drive connection, which belongs to a workspace (ADR-043), and a Calendar connection, which belongs to a person (ADR-058). Two things were wrong with how that access ended.

- **Deleting an account didn't end it.** The Calendar token was deleted with the account, but the grant stayed listed in the person's Google account. For Drive it was worse: the connection outlives the person, so their sealed token stayed in the database, unused.
- **Disconnecting could end too much.** Google's revoke ends the *whole grant* between an account and Atlas's OAuth client, not one token. ADR-043 knew this, but its check only looked at Drive connections, and Calendar had no check. With one Google account used for both, disconnecting Calendar stopped the Drive sync, and disconnecting Drive stopped Calendar. This was found while reading the code for the first problem.

## Decision
- **One rule, in one place** (`connectors/googleGrants.ts`): a token is revoked only when no Drive or Calendar connection still uses that Google account. Every path that ends access goes through it: both disconnects, reconnecting with another account, a refused or failed connect, deleting an organization, and deleting an account.
- **Deleting an account removes its Google tokens in the same transaction**, then revokes them once it has committed.
  - The Calendar connection is deleted.
  - A Drive connection stays with its workspace, as ADR-051 decided, and so do its documents. Its token is emptied, and it's marked `needs_reconnect`. It had already stopped syncing in effect, because a sync runs only as a person who may still do it.
  - An emptied token doesn't count as using the account.
- **Revoking is best effort.** It runs after the commit, and the response doesn't wait for Google. A deletion must not fail, or be undone, because Google is unreachable.

| Choice | Decision | Alternative | Why |
|---|---|---|---|
| When to revoke | After the commit | Before, or inside the transaction | If the deletion then rolled back, the person would keep an account whose connections had been cut. |
| The Drive connection | Keep it, with no token | Delete it | Deleting it would orphan the documents it keeps in step, and the workspace would lose sight of which folder they came from. |
| An emptied token | An empty string | A nullable column | The secret box already refuses to open it, so every reader handles it as revoked. It needs no migration. |

## Results
- 7 integration tests:
  - Calendar disconnected while Drive uses the account, then Drive, and the reverse;
  - an organization deleted while Calendar uses the account;
  - an account deletion that revokes both and empties the Drive token;
  - a colleague's connection on the same Google account left working;
  - Google unreachable;
  - a refused deletion that touches nothing.
- The tests use fake Google clients, which record what was revoked. Google refusing a token after a revoke was seen live in ADR-058.

## Known limitations
- **No retry.** If Google can't be reached, or the process stops right after the commit, the grant stays listed in the person's Google account. Atlas no longer has the token, so it can't use it. The person can remove it from their Google account's settings.
- **Connections are matched by email address.** Someone who renames their Google account between connecting Drive and Calendar looks like two accounts, and disconnecting one could end the other. Storing Google's stable account id would fix it.
- **Connections emptied only from now on.** An account deleted before this change leaves its Drive token sealed in the workspace's connection until someone reconnects or disconnects it.
- **Signing in with Google uses the same client.** Revoking also makes Google ask for consent at the next sign-in. Nothing else about signing in changes.

## Interview notes
- *What does revoking a Google token do?* It ends the grant, which is per account and client, so every token from that client for that person dies. That turns "disconnect" from a local action into a shared one: you have to ask who else is using the account first.
- *Why did the bug appear?* The rule lived with Drive, as a query over Drive's table. It was correct until a second connector shared the OAuth client. Moving it out of either connector makes the rule about the thing it protects, the Google account. A third connector has one function to extend.
- *Why not revoke inside the transaction?* An HTTP call can't be rolled back, and it would hold row locks while waiting for Google. Commit what you control first, then tell the outside world.
