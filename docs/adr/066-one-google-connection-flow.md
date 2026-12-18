# ADR-066: One way to connect a Google account

- Status: accepted
- Builds on: [ADR-043](043-google-drive.md), [ADR-058](058-dates-into-google-calendar.md), [ADR-059](059-ending-google-access.md)

## Context

Drive and Calendar each had their own copy of two things: the calls that get, refresh and
revoke a Google token, and the trip to Google's consent screen and back. The second holds the
checks that stop someone finishing their own connection in your browser.

The copies still behaved the same, but nothing kept them that way. A security fix had to be
made twice, and Calendar's copy had fewer tests than Drive's.

## Decision

1. **One token client** (`connectors/googleOAuth.ts`). Drive and Calendar give it their scope and
   add their own calls.
2. **One trip to Google and back** (`http/googleConnect.ts`): the sealed cookie, the state check,
   swapping the code, checking what was granted, and giving back a token that is no use.
3. **Each connector keeps what differs**: who may connect, what to save, and where the person
   returns to.
4. **No change in behaviour.** Addresses, cookies, error codes and stored data are the same, so
   existing connections carry on.

| Decision | Why | Cost |
|---|---|---|
| Functions that take options, not a base class | The two share steps, not an identity; each still reads top to bottom | A few options to pass |
| Each connector keeps its own error codes | They are stored in the database and shown in the app | The token client is told how to make the error |
| One "access revoked" error for both | It means one thing: Google refused the token | None |
| Signing in with Google stays separate | It keeps no token, and must check the ID token's signature. One function doing both would need a switch for its most important check | Two files still know Google's address |

## Results

- The tests were written first and passed on the old code, then on the new: 7 for the token
  calls and 5 for the trip, each run for both connectors.
- Calendar is now tested for a wrong state, a forged cookie, a cookie from the other connector,
  and a cancel. It wasn't before.
- Taking the state check out of the shared file makes the tests of both connectors fail.

## Known limitations

- Tested with a stand-in for Google, not by connecting a real account again.
- Drive and Calendar still read Google's other refusals in their own way. For example, only
  Calendar names a rate limit.
- A connection is still matched by email address (ADR-059).

## Interview notes

- **When is duplication worth removing?** When the copies must change together. Two connectors
  that happen to look alike can stay apart; two copies of one security check can't.
- **How do you refactor security code safely?** Write down what it does as tests, run them on the
  old code, move it, run them again. Then break the check on purpose to see that they notice.
- **What does the state check stop?** An attacker starts connecting their own Google account and
  sends you the last link. Without the check your browser finishes it, and your dates go to
  their calendar.
- **Why is the cookie sealed for one connector?** Both cookies hold the same kind of data. Sealing
  each with its own context means one can't be passed off as the other.
