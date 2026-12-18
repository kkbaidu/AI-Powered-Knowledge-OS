# ADR-067: No values from addresses in logs or traces

- Status: accepted
- Builds on: [ADR-004](004-observability-and-request-pipeline.md), [ADR-023](023-observability.md), [ADR-039](039-google-sign-in.md)

## Context

When someone comes back from Google, the address holds a one-time code and a state value. The
request log recorded the whole address, and so did the traces. This was seen while connecting a
real Google Calendar. It applied to signing in with Google too.

The risk was low. The code works once, for minutes, and only with Atlas's client secret and a
value sealed in the person's cookie. But logs and traces are copied, kept and read by more
people than the database is, and a secret shouldn't depend on being useless.

## Decision

Record the path and the names of the parameters, and hide every value:
`/callback?state=[REDACTED]&code=[REDACTED]`. One function (`http/hideQueryValues.ts`) does it for
the request log and for the traces of incoming requests.

| Decision | Why | Cost |
|---|---|---|
| Hide every value, not a list of secret names | A list misses the next one. The tracing library has such a list, and `code` isn't on it | Filters and page numbers aren't in the log either |
| Keep the names | They show what kind of request it was | None |

## Results

Two requests to the Google callbacks, with the real tracing setup and a stand-in collector: the
old build wrote the values to the log and to the traces, the new one to neither. Unit tests cover
the function and the log.

## Known limitations

- Lines already in a log keep what they have. The codes in them have expired.
- No test covers the trace setting; it was checked by hand, as above.
- Names are recorded as sent, and so is the path. Secrets must not go there: invitation and reset
  links keep theirs after "#", which a browser never sends (ADR-036).
- A load balancer or proxy in front of Atlas keeps its own log, with whole addresses. None is
  turned on in the AWS setup; whoever turns one on should know this.

## Interview notes

- **Why does OAuth put a code in the address at all?** A redirect is the only way to pass
  something back through the browser. That's why the code works once, expires quickly and needs
  another secret to use.
- **Why hide everything instead of the known secrets?** A list fails silently: nobody notices the
  name that was missed. Hiding everything fails visibly: someone misses a value while debugging,
  and can allow it on purpose.
- **Why check the traces too?** They record the same request through a different library. Fixing
  only the log that showed the problem would have left the other copy.
