# ADR 036: session checkpoint links, one-hop redirects, navigation steps and approved subresources

Status: accepted (issue #74, requested by the maintainer, without a separate feature-freeze assignment,
as an exception to the feature freeze of the MVP); SDK 0.4.0. Extends
[ADR 034](034-interactive-browser-sessions.md), [ADR 003](003-scraper-lifecycle.md),
[ADR 006](006-network-security.md), [ADR 008](008-compatibility.md) and
[ADR 035](035-plugin-processes.md). Budgets and pacing of subresources are amended by [ADR 039](039-session-budgets.md).

## Context

Public pages that serve authorized links sometimes place them behind multi-document flows on more
than one declared host:

- A control on one declared document lands on a known checkpoint document that offers a published
  link to the final document (or reaches it by script by itself).
- A checkpoint link points at a jump URL (a separate shortener host, or a path on the checkpoint
  host) whose only useful answer is one HTTP redirect. Loading that jump document in Chromium sends
  browser headers and executes its scripts, and landing on a callback without the session's own
  cookies fails.
- An offer page initializes a session code through same-origin JSON endpoints and through exact
  third-party scripts, and its links depend on session cookies that only survive inside one context.

ADR 034 deliberately excluded external-host hops, cross-origin subresource origins and non-click
steps. Those exclusions were narrower than the legitimate flows above, so this ADR amends only the
listed non-goals and keeps every other ADR 034 invariant.

## Decision

All new capabilities are opt-in on `browser-session` (`@trickstarr/sdk` **0.4.0**) and are shown to
the operator in the admin preview mapping (`redirectHops`, `browserScripts`, `adHosts`) and in the
Web UI (`ManifestFacts`) before approval.

### `via`: one optional link on a declared intermediate document

`BrowserStep.via` is `{ on: { host, pathPrefix? }, click, redirect? }`:

- `via.on.host` and `destination.host` must be in `allowedHosts`.
- After the step's click, the session waits for a loaded document at `destination` or `via.on`.
  If it is already at `destination`, `via` is skipped.
- Otherwise the page must already match `via.on` and pass the normal document refusal, challenge
  and `maxResponseBytes` checks. If it then reaches `destination` on its own, `via` is skipped.
  Otherwise one visible `via.click` control must become actionable before the step timeout. If the
  page reaches `destination` during that wait or while activating `via.click`, the fallback stops
  and the step finishes at `destination` normally.
- `via.click` is a same-window action on a published **anchor** (`<a>`/`<area>`): its `href` must
  resolve to `destination` (exact `host` and segment-bounded `pathPrefix`), be unique, not be a
  download, and be allowed by `allowedHosts`. Non-anchor controls and forms are refused for `via`.
  A `via` step cannot open a popup.

### `redirectHops` and `via.redirect`: one HTTP redirect outside Chromium

A manifest may declare `redirectHops` (1 to 8 distinct entries) of
`{ source, via, destination, pathPrefix? }`:

- `source` and `destination` must be in `allowedHosts`.
- `via` may be outside `allowedHosts`, or equal `source` **only** when `pathPrefix` is given and is a
  non-root segment-bounded prefix (`redirectPathPrefixSchema`: `/<seg>(/<seg>)*`, ASCII letters,
  digits, `_`, `-`, at most 2048 characters). Root `/` is never a redirect scope.
- `via.redirect` is `{ host, anchor, pathPrefix? }` on a `via` step with `on.pathPrefix` set.
  `network-runtime` rejects the session before opening a page unless a manifest `redirectHops` rule
  matches `source = via.on.host`, `via = redirect.host`, `destination = destination.host` and
  `pathPrefix = redirect.pathPrefix` exactly.

When `via.click` resolves to an `href` inside `redirect` (`destination({ host, pathPrefix })`, no
fragment, URL length at most 8192):

1. `followActivatedAnchor` arms a guard in a Chromium **isolated world** through CDP, bound to the
   exact top-frame document, the exact `href` and the exact selector. The anchor must be the only
   match, connected, unmodified, with no `download`, `ping`, `onclick`, `disabled` or
   `aria-disabled="true"`, `target` empty or `_self`, and no `<base href>` or `<base target>`. A
   `MutationObserver` rejects any attribute change.
2. A real, trusted, unmodified left-button click is performed. Default browser navigation is
   cancelled at capture time. If the anchor changed, or another click or script mutation occurred,
   the session fails with `ACCESS_DENIED` and no jump request is sent.
3. The host calls `EgressProxy.redirectOnce`, which issues **one** `GET` over a socket of its own
   through the dialer (`readSingleRedirect`), **outside** Chromium:
   - No cookies, `Authorization`, `Referer` or browser `Sec-*` headers are sent; only `Host`,
     `User-Agent` and `Connection: close`. `Set-Cookie` from the jump never reaches the browser.
   - The jump document's body is never read or executed; the socket is destroyed in `finally`.
   - The request consumes one unit of the shared session `maxRequests` budget, counts header bytes
     against `maxBytes`, passes the source's rate pacing (`admit`), and has a bounded socket
     timeout. Each jump URL may be used only once per session (`usedRedirects`).
   - Status and refusal headers are judged with the normal source policy: `401`, `403`, `429`,
     `451`, `5xx` and challenges fail and cool down the source.
   - Only a 301/302/303/307/308 with **exactly one** well-formed `Location` header is accepted.
4. The `Location` target is resolved against the jump URL and checked **before** `page.goto`:
   `next.href` at most 8192 characters, `next` must match `linkMustLeadTo` (the declared
   `destination.host` and its `pathPrefix`) and `isAllowedUrl(next, allowedHosts)` (HTTPS, default
   port, no credentials, declared host). Relative chains back to the jump host fail this check.
5. Only after those checks does Chromium navigate (`page.goto`) to the final target inside the
   session's normal context. That final navigation goes through the egress proxy, dialer, host
   allowlist, request/byte budgets and host-only session cookies. `via` afterwards returns to the
   normal `destination` check (`finishStep`), which also checks `waitForSelector` and refusals.

Chromium itself never opens a connection to a jump host outside `allowedHosts`. Top-level
documents, frames, `fetch`, iframes and subresources to undeclared hosts remain refused as in
ADR 034.

### `navigate`: declarative GET navigation inside the session

`BrowserStep` has either `click` or `navigate` (exactly one; `via`, `index` and `popup` are only for
`click`; `minDelayMs` is allowed on both). `destination` remains required and checked.

`navigate` is one of:

- `{ host, path, query? }`: a plain GET to `https://<host><path>?<query>` built with `targetUrl`
  (absolute path without query/fragment/backslash, URL length bounded). `host` must be in
  `allowedHosts`, checked in `network-runtime` before opening a page and again before navigating.
  Query values are strings (at most 2048 characters), `{ fromUrl: 'pathname' }`, or `{ fromJson:
'<key>' }`. `pathname` is the current document's decoded `pathname` with leading and trailing
  slashes removed.
- `{ fromJson: '<key>' }`: the string field `<key>` of the last JSON document read by a preceding
  `navigate` step. The value must parse as a URL and pass `isAllowedUrl(value, allowedHosts)`
  before `page.goto`. It is never given to `fetch`.

The navigation keeps the session context's cookies (host-only, per ADR 034). If the answer has an
`application/json` content type and its body is at most 1 MiB, the body is parsed with
`readBoundedJson` (max depth 12, 2000 keys, 1000 items per array, 1 MiB strings) and kept only if
the root is a plain object. That object becomes the remembered JSON for `fromJson` fields. Any
`click` step or any non-JSON/oversized/malformed JSON answer clears it. A `fromJson` reference to a
missing field, or a field that is not a non-empty string of at most 400 characters, fails with
`PARSE_FAILED` before navigating. The maximum of 8 steps per session is unchanged.

### `browserScripts` and `adHosts`: approved subresources on declared session pages

Both manifest fields require `browser-session` and only affect `interact` sessions. Neither
`scraper.fetch` nor `scraper.render` nor `allowedHosts` changes, and neither field adds its hosts to
the session's top-level navigation allowlist.

- `browserScripts` (1 to 8 distinct entries) declares `{ pageHost, host, path }`:
  - `pageHost` is in `allowedHosts`; `host` is a separate host outside `allowedHosts`; `path` is an
    exact `.js` path (max 240 characters, no query or fragment).
  - The renderer approves a browser request only when it is a non-navigation `script` GET in the
    main frame, with `redirectedFrom() === null`, no query and no fragment, whose current top-level
    document is `https://<pageHost>/...` and whose URL is exactly `<host><path>`.
  - Each approval is a **one-shot token** keyed by `host + path` stored in the egress proxy. The
    proxy independently checks `GET`, no body, `Sec-Fetch-Dest: script`, the one-shot token and the
    exact manifest entry, then dials only approved script hosts. It sends no cookies, `Referer` or
    `Authorization`, asks for identity encoding, follows no redirects, and strips `Set-Cookie` and
    `WWW-Authenticate` from answers.
  - Only status `200` with an identity `application|text/(x-)javascript` content type is passed to
    the page. Anything else (redirect, HTML, compression, non-200) is answered with an empty `502`
    so the script fails locally (`onerror`) without running and the page goes on.
  - Requests and bytes (headers and body) count against the session's `maxRequests` and `maxBytes`
    budgets. Approved script responses are logged with `host`, declared `path` and HTTP `status`
    only.
- `adHosts` (1 to 12 distinct entries) declares `{ pageHost, suffix }`:
  - `pageHost` is in `allowedHosts`. `suffix` is an exact hostname that is neither equal to, nor a
    parent domain of, any entry in `allowedHosts` (so the ad lane can never shadow a declared host).
  - The renderer approves a non-top-navigation, read-method (`GET`/`HEAD`), bodyless, hash-less
    subresource request only when the owning page's main frame is on `pageHost` and the URL host is
    `suffix` or ends with `.<suffix>`. Each approval is a one-shot token in the proxy.
  - The proxy sends no cookies, `Referer` or `Authorization`, strips `Set-Cookie` and
    `WWW-Authenticate` on the way back, follows no redirects, and passes status, content type and
    transfer encoding through so ordinary ad formats load. Request/byte budgets apply.
  - Ad answers are **not** judged by the source's refusal policy and do not trigger source cooldown
    (an ad host returning 403 or 500 does not refuse the source's document). Top-level navigation
    to an ad host, clicks pointing to one, iframes/documents on an ad host and `fetch`/`render`
    to it are refused.

## Invariants kept from ADR 034 and the engineering guide

- One disposable browser context per call, destroyed in `finally`; no persistent profiles, no
  cross-call cookie jars, no host-only cookie sharing with `Domain=` cookies.
- No provider handle to `Page`, `BrowserContext`, cookies or arbitrary JavaScript evaluation.
  `followActivatedAnchor` runs in an isolated world that exposes no binding to page scripts and
  removes its global afterwards.
- `401`/`403`/`429`/`451` and challenges from declared hosts (documents, frames, subresources or an
  approved jump redirect) still end the session and cool down the source.
- Dialer address policy (public IPs only, DNS rebinding checks), TLS verification, WebSocket and
  WebRTC/WebTransport blocking, service worker blocking, download blocking and read-only methods
  apply unchanged to everything that enters Chromium or `redirectOnce`.
- Plugins run in separate processes as **trusted code, not a sandbox** ([ADR 035](035-plugin-processes.md)).
  These rules govern what the shared scraper and browser do for a provider and what the operator
  approves; they are not a containment boundary for malicious plugin code.

## Non-goals

- **No CAPTCHA, challenge, login, authentication or paywall bypass.** Refusals and challenges fail
  closed; nothing here solves or evades them.
- **No anti-bot or invalid-traffic workarounds.** No fingerprint spoofing, no simulated ad clicks,
  no synthetic ad impressions, no interaction with traffic-quality beacons.
- **No general browser opening on jump or ad hosts.** Chromium never loads a jump document of a
  `redirectHops` hop and never navigates top-level to an `adHosts` or `browserScripts` host.
- **No generic arbitrary-URL fetching for providers.** `redirectOnce` is reachable only through an
  approved manifest `redirectHops` rule and an intact, published anchor activation, and returns only
  a checked final destination inside `allowedHosts`.

## Compatibility

Under [ADR 008](008-compatibility.md), additive contract capabilities take a minor version, and while
the SDK is `0.x` that minor version is breaking so older hosts reject plugins that require the new
fields. `@trickstarr/sdk` and `@trickstarr/provider-testing` both move from `0.3.0` to `0.4.0`.
Providers declaring `"sdk": "^0.4.0"` load on this host. Providers targeting this host — including
click-only providers whose steps do not use any new field — must update their `"sdk"` range to
include `0.4.0`: older ranges such as `^0.3.0` are refused at admission on a 0.4.0 host (the step and
manifest _shapes_ without the new fields remain unchanged inputs, only the version range gate
changes). Providers that keep `^0.3.0` continue to run unchanged on older 0.3.x hosts only.

The `@trickstarr/provider-testing` fixture scraper applies the same host and `redirectHops` checks
offline for `via`, `via.redirect` and `navigate`.

## Alternatives

- **Let Chromium navigate natively through `sessionHosts` outside `allowedHosts`.** Rejected here:
  native navigation exposes browser headers and TLS fingerprint to the jump host, executes or loads
  its document, cannot reliably isolate jump `Set-Cookie` from the context, and still needs a rule
  per intermediate hop rather than one approved redirect. Keeping Chromium off the jump host avoids
  all four problems; the session cookie that matters (on `destination`/`source`) is sent only on the
  final in-session `page.goto`.
- **Give providers `scraper.fetch` with `cookie` headers or a session-cookie jar API.** Rejected:
  exposes session cookies to plugin code and logs, and cookies alone are not the requirement — the
  final callback must run in the same browser context that earned them.
- **Follow redirects natively with `fetch` redirects or multiple `interact` calls.** Rejected:
  `interact` recreates the browser context each call, losing cookies; automatic redirect following
  would follow unvalidated chains and could hit undeclared hosts before checking them.
- **Raise the Web UI JavaScript budget to fit manifest labels.** Raised from 95 kB to 150 kB by
  maintainer decision (the 95 kB budget had no headroom left; CSS stays at 6 kB). The three optional
  groups still share one compact `<dt>/<dd>` loop.

## Consequences

- Providers with authorized multi-host gate flows can complete them in one context, without
  arbitrary JavaScript, without exposing cookies, and without visiting jump hosts in Chromium.
- Manifests using these capabilities are visibly larger and more specific during operator review:
  exact redirect triples/prefixes, exact script URLs and exact ad suffixes all appear in the admin
  API and Web UI.
- `adHosts` weakens ad blocking for subresources on the declared session pages for the declared
  suffixes, in exchange for cookie-less, `Set-Cookie`-stripped, budget-counted subresource loads.
  Operators should treat `adHosts` and `browserScripts` declarations as part of plugin trust review.
