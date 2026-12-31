# ADR 039: budgets and pacing inside a browser session

Status: accepted (requested by the maintainer, as an exception to the feature freeze of the MVP). Amends
[ADR 036](036-session-hops-navigation-and-subresources.md) and [ADR 003](003-scraper-lifecycle.md).

## Context

Documents, their resources, `browserScripts` and `adHosts` of a session shared one count of requests, one of bytes and
one line for the rate limit. A page with many ads could use up `renderMaxRequests`, or make the next document wait
behind all of them, although the documents are what the session is for.

## Decision

**Shares.** `scraper.renderMaxRequests` and `scraper.renderMaxBytes` stay the limits of the whole session. Within them,
the egress proxy gives each kind a fixed share. Nothing new can be configured. With the defaults:

| Kind                              | Requests               | Bytes                   | At once |
| --------------------------------- | ---------------------- | ----------------------- | ------- |
| Everything but documents together | All but a quarter (75) | The limit of the whole  |         |
| `browserScripts`                  | 30% (30)               | 20% (4 MiB)             | 8       |
| One script                        | 10                     | 2 MiB for each response | 8       |
| `adHosts`                         | 40% (40)               | 30% (6 MiB)             | 16      |

- The quarter for documents is at most 32 requests, which is enough for eight steps with redirects.
- What exceeds its share is refused or cut off on its own, counts as denied, and the session goes on. Only the limit of
  the whole ends a session, as before.
- "At once" includes waiting for the rate limit. Chromium opens at most 32 connections to a proxy, so ads and scripts
  leave some for documents.

**Lines.** Requests to the source wait in one line and those to script and ad hosts in another, one at a time in each.
Documents go ahead of the resources in the first, and scripts ahead of ads in the second. A document waits for at most
one request that is already on its way through the rate limit. Whoever gives up leaves the line at once.

**Rates.** Scripts and ads have a bucket of their own for each provider, with the same rate, besides the bucket of
their host and the global one. They no longer use up the rate of the source. The source gets no more requests than
before: its own bucket is unchanged. Without time for one more script or ad, only that one is refused. A source that is
suspended still ends the session, whichever request notices it.

Renders without steps keep their one limit. Their documents go ahead in the line, too.

## Alternatives

- **Settings for each share.** Five more numbers that nobody can judge without measuring. The two existing ones scale all.
- **A session for ads apart.** Another context has other cookies and another page.
- **Interrupting a request that waits for the rate limit.** Saves a document at most one turn, for a line that is harder
  to reason about.
- **No pacing for ads.** The rate limits protect every host, not only the source.

## Consequences

- A page that needs more than 40 ads, or more than 16 at once, loads only part of them.
- Chromium counts bytes once more after decompression, for the whole session. Ads that decompress to more than
  `renderMaxBytes` still end it.
- A provider with sessions may send up to twice its rate in total, but to different hosts, and never above the global rate.
