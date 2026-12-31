# @trickstarr/sdk

The provider contract. It has one entry point; deep imports are not supported. Design decisions:
ADRs 002, 008, 009 and 010 in the [Trickstarr repository](https://github.com/jfxdev/trickstarr).

## Provider

A plugin default-exports `defineProvider(...)`:

| Member                   | Returns            | Notes                                             |
| ------------------------ | ------------------ | ------------------------------------------------- |
| `manifest`               | `ProviderManifest` | Plain data, checked before the provider is loaded |
| `search(query, context)` | `SearchPage`       | One bounded page per call                         |
| `resolve(ref, context)`  | `Artifact`         | Only references this provider issued              |
| `health(context)`        | `ProviderHealth`   | A probe of the source                             |

`context` holds `config`, `scraper`, `logger`, `clock`, `signal`, `deadline` and an optional
`cache`. The scraper is the only way to reach the network.

[A minimal provider](../../docs/minimal-provider.md) shows the contract in code, with a conformance run.

## Scraper

| Call                 | Fields                                                   | Returns                       |
| -------------------- | -------------------------------------------------------- | ----------------------------- |
| `fetch(request)`     | `host`, `path`, `query?`, `method?`, `headers?`, `body?` | `status`, `headers`, `body`   |
| `render(request)`    | `host`, `path`, `query?`, `waitForSelector?` (CSS)       | `status`, `html`              |
| `interact?(request)` | Initial render request and up to eight steps, `result?`  | `status`, `html` or `content` |

`host` is one of `allowedHosts`, always over HTTPS on port 443. `method` is `GET` or `POST`; `POST`
must be declared in `capabilities.httpMethods`. The only headers are `accept`, `accept-language` and
`x-requested-with`. A body is `{ type: 'json', value }` or `{ type: 'form', fields }`, at most
64 KiB. HTTP requests do not expose cookies or credentials ([ADR 011](../../docs/adr/011-scraper-requests.md)).

`401`, `403`, `429`, `451`, `5xx` and challenges reject with a `ProviderError`; other statuses, such
as `404`, are returned. Do not catch those errors to retry. A render never loads images, media or
fonts and keeps nothing between calls.

A rendered page may only send `GET` and `HEAD`, and everything it loads counts against the rate
limits, one request at a time. A page that needs more requests than fit in the deadline fails with
`TIMEOUT`, and a failed render is not retried. Prefer `fetch` where it is enough.

A provider using `interact` declares the `browser-session` transport and an SDK range that includes the
version of the host, such as `^0.5.0`. Older ranges fit only older hosts. Each step has exactly one action and an expected `destination` on
`allowedHosts` (with optional `pathPrefix` and `waitForSelector`), plus optional `minDelayMs`:

- **`click`**: a CSS selector, with optional DOM `index` (`0..24`) or `popup: true`. Each click must
  lead to a new document. Optional `via` (`{ on: { host, pathPrefix }, click, redirect? }`) activates
  one published same-window anchor on a declared intermediate document whose `href` leads to
  `destination`, unless the page reaches `destination` on its own first.
- **`navigate`** (SDK `^0.4.0`): a GET navigation inside the session's cookies to
  `{ host, path, query? }` (host on `allowedHosts`; query values may be strings,
  `{ fromUrl: 'pathname' }`, `fromJson` or `fromSelector`), or to the URL on `allowedHosts` that a
  `fromJson` or `fromSelector` holds. The last JSON object response (bounded) is remembered for `fromJson` until a
  click or a non-JSON answer. `index`, `popup` and `via` are not allowed with `navigate`.

Values that the source publishes:

- `{ fromJson: 'data.url' }` is one literal key of the root object, dots included.
- `{ fromJson: { path: ['data', 0, 'url'] } }` (SDK `^0.5.0`) follows up to eight keys of objects and
  positions in arrays. Only own properties count, and prototype keys are refused.
- `{ fromSelector: 'a.next', attribute: 'href' }` (SDK `^0.5.0`) reads `href`, `content` or a `data-*`
  attribute of the only element that matches. A relative URL refers to what it does in the page.

A value for a query has at most 400 characters, and a URL to go to at most 8192, as sent. Missing,
empty and longer ones are `PARSE_FAILED`; a URL that is not allowed is `ACCESS_DENIED`.

`result: { type: 'json' | 'text', maxBytes? }` (SDK `^0.5.0`) returns the body of the final document as
`content`, `{ type: 'json', value }` or `{ type: 'text', text }`, with an empty `html`. It must be UTF-8
with a matching `Content-Type` (`application/json`, `application/*+json` or `text/plain`) and at most
1 MiB, or the call fails with `PARSE_FAILED`. Without `result`, `html` is the markup as before.

With `via.redirect` (`{ host, anchor, pathPrefix? }`) the click must be an intact, unmodified
activation of the published anchor matching `anchor`, and its `href` must sit inside
`redirect.host` and `redirect.pathPrefix`. The host resolves **one** HTTP redirect from that URL
outside Chromium (no cookies or browser headers, once per URL per session, shared budgets) and
opens its target in the session only if it matches `destination` and `allowedHosts`. The step
requires `via.on.pathPrefix` and an exact matching `redirectHops` rule in the manifest.

Frames and subrequests to undeclared hosts are blocked and the session goes on, but a click,
navigation or window that leads there ends it, and so does any refusal of a declared host or an
approved redirect hop. All steps run in one disposable context under the same host policy,
deadline and budgets, with no retries and no cross-host cookies or `Referer`.

With SDK `^0.4.0`, a manifest may also declare `browserScripts` (`{ pageHost, host, path }`) and
`adHosts` (`{ pageHost, suffix }` for a host and all below it, or `{ pageHost, host }` for exactly one,
SDK `^0.5.0`). They load **only as subresources** of declared `pageHost`
pages in `interact` sessions — never as top-level documents, `fetch`/`render` targets or iframe
documents. They carry no session cookies or `Referer`, drop `Set-Cookie`, and count against session
request/byte budgets, of which scripts and ads get only a share ([ADR 039](../../docs/adr/039-session-budgets.md)). See [ADR 034](../../docs/adr/034-interactive-browser-sessions.md) and
[ADR 036](../../docs/adr/036-session-hops-navigation-and-subresources.md).

## Manifest

| Field                       | Meaning                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `manifestVersion`           | `1`                                                                                                                              |
| `id`                        | Lowercase, hyphenated, at most 40 characters                                                                                     |
| `version`                   | Exact SemVer                                                                                                                     |
| `sdk`                       | Supported SDK range with an upper bound, such as `^0.5.0`                                                                        |
| `categories`                | `movie`, `series`, `game`                                                                                                        |
| `capabilities`              | `transports` (`http`, `browser`, `browser-session`), `httpMethods` (default `['GET']`), `pagination`, `searchFields`             |
| `allowedHosts`              | Exact hostnames; no wildcards, IP addresses or local names                                                                       |
| `redirectHops`              | Optional 1–8 approved `{ source, via, destination, pathPrefix? }` rules for `via.redirect` (`browser-session` only)              |
| `browserScripts`            | Optional 1–8 `{ pageHost, host, path }` exact script URLs loadable as subresources on a `pageHost` session page                  |
| `adHosts`                   | Optional 1–12 `{ pageHost, suffix }` or `{ pageHost, host }` ad hosts loadable as subresources only on a `pageHost` session page |
| `ratePolicy`, `cachePolicy` | Requests to the runtime, which enforces its own ceilings                                                                         |
| `configSchema`              | JSON Schema (2020-12) for an object; only local `$ref`                                                                           |
| `maintainers`               | At least one `{ name, contact? }`                                                                                                |
| `deprecation`               | Optional `{ since, message, removalDate?, replacementId? }`                                                                      |

Set `additionalProperties: false` in `configSchema` so that typos are rejected.

## Data

- `SearchQuery`: `title`, `aliases`, `year`, `category`, `language`, `pageSize`, `cursor`, plus
  `season` and `episode` for `series`. Unknown values are `null`.
- `ReleaseCandidate`: `ref`, `category`, `metadata`, `infoHash`, `sizeBytes`, `seeders`,
  `provenance`. The application publishes it as `Release` with `id` and `providerId`.
- `ArtifactMetadata`: `name`, `description`, `bio`, `releaseDate`, `attributes`.
- `Artifact`: `magnet` (`uri`) or `torrent` (`bytes`, at most 5 MiB), with `expiresAt`.
- `SearchPage`: `items`, optional `nextCursor`, optional `total`.

Recommended `attributes`, all optional; read them with `readAttributes(category, attributes)`:
`imdbId`, `tmdbId`, `year`, `genres`, `languages`, `edition`, `quality`, `artworkUrl`; also
`season` and `episode` for series and `platform` for games. Prefix custom keys with your
provider ID, for example `mock.rank`.

Each boundary type has a runtime schema (`searchPageSchema`, `artifactSchema`, and so on).

## Errors

Reject only with `ProviderError(code, message, { retry? })`. Test with `isProviderError`, not
`instanceof`.

| Code                                                                        | Use                                                 |
| --------------------------------------------------------------------------- | --------------------------------------------------- |
| `RATE_LIMITED`, `CHALLENGE_REQUIRED`, `ACCESS_DENIED`                       | Report. Never retry or work around                  |
| `TIMEOUT`, `CANCELLED`, `UNAVAILABLE`                                       | The call or the source did not complete             |
| `INVALID_QUERY`, `INVALID_CURSOR`, `INVALID_REFERENCE`, `EXPIRED_REFERENCE` | Bad input                                           |
| `UNSUPPORTED_CAPABILITY`, `NOT_FOUND`                                       | Not offered, or gone                                |
| `PARSE_FAILED`                                                              | The source changed; distinct from a network failure |
| `INTERNAL`                                                                  | A defect                                            |

Never put secrets, cookies, signed URLs or raw pages in messages or logs.
