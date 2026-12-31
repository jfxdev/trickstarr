# ADR 034: bounded interactive browser sessions

Status: accepted (requested by the maintainer, without an issue, as an exception to the feature freeze of the MVP);
SDK 0.3.0. Extends
[ADR 003](003-scraper-lifecycle.md), [ADR 006](006-network-security.md) and
[ADR 011](011-scraper-requests.md). Amended in part by [ADR 036](036-session-hops-navigation-and-subresources.md)
(SDK 0.4.0) for checkpoint links, scoped one-hop redirects, declarative `navigate` steps and approved
page subresources.

## Context

Some authorized sources expose public content behind client-side controls that become active after
page initialization or open another document on the same provider's declared hosts. Individual
`render` calls create a fresh browser context each time, so they cannot perform an ordered sequence
of bounded actions within one context.

## Decision

Add the opt-in `browser-session` transport and optional `ScopedScraper.interact` method in
`@trickstarr/sdk` `0.3.0`:

- A provider that uses `interact` declares `"browser-session"` in `capabilities.transports`.
  Calling `interact` without declaring that transport rejects with `UNSUPPORTED_CAPABILITY`.
- An `InteractiveRequest` extends `RenderRequest` with `steps`: between `1` and `8` ordered
  `BrowserStep` entries (`MAX_BROWSER_SESSION_STEPS`).
- Each `BrowserStep` declares:
  - `click`: a single CSS selector (no `>>` combinators, no control characters, non-blank, at most
    500 characters).
  - `index` (optional): zero-based DOM index (`0..24`, `MAX_BROWSER_STEP_INDEX`). When omitted, a
    unique match is required, and several matches are `PARSE_FAILED`.
  - `minDelayMs` (optional): minimum elapsed wall time before attempting the click (`0..30000`,
    `MAX_BROWSER_STEP_DELAY_MS`). Rejected immediately with `TIMEOUT` if it cannot finish before the
    call deadline. It only adds time: a control that the page keeps disabled is never forced.
  - `popup` (optional): when `true`, accepts at most one popup opened by the clicked control whose
    `opener()` matches the current page. Unrequested popups are closed immediately.
  - `destination`: exact expected `host` (must be in `allowedHosts`), optional segment-bounded
    `pathPrefix`, and optional `waitForSelector` (visible CSS selector).
- Each click must lead to a new document. A click that only changes the present one ends in
  `TIMEOUT`.
- Only the final document is returned as `{ status, html }`.

### Runtime and security invariants

- **One slot, one context, no retries.** A session runs once through the existing governor as
  `kind: 'browser'`, `idempotent: false`. It shares `browserContexts`, `sourceConcurrency`, queue,
  turn-taking, deadline, cancellation, rate-limit token buckets, `renderMaxRequests`,
  `renderMaxBytes`, and `maxResponseBytes`.
- **Strict host confinement.** Nothing leaves the provider's declared `allowedHosts`, HTTPS and port
  443, and no undeclared host is ever contacted. What differs is the consequence:
  - A click target (`a[href]`, `area[href]`, form `action`/`formaction`), top-level navigation,
    redirect of a document or new window that leads elsewhere **ends the session**.
  - A frame or subrequest to another host is **blocked, and the session goes on**. Many pages
    refer to third parties, and none of them would work otherwise.
  - Existing dialer checks (public-address policy and DNS rebinding protection), ad blocking,
    WebSocket blocking, WebRTC/WebTransport disabling, service worker blocking, download blocking,
    and read-only method enforcement (`GET`/`HEAD`, no request body) apply unchanged.
- **No cross-host or cross-session credentials.** The egress proxy drops `Authorization`, `Cookie`,
  `Referer`, and `Accept-Encoding` on every session request:
  - It forwards `Referer` only when its origin exactly matches `https://<host>`.
  - It forwards only host-only cookies belonging to the exact destination hostname within the
    single disposable browser context (`domain === hostname`; `Domain=` cookies are dropped even for
    declared sibling subdomains).
  - It requests `Accept-Encoding: identity` and aborts on non-identity `Content-Encoding` so the
    proxy counts decoded bytes authoritatively before browser events report them. A source that
    compresses regardless therefore cannot be used with sessions. Its refusals still count as such.
  - Every context is destroyed in `finally` on completion, error, timeout, cancellation, or shutdown.
- **Fail-fast refusals and cooldown.** `401`, `403`, `429`, `451` or a challenge from a declared
  host ends the session, also during a wait, and the source cools down. This holds for documents,
  frames and every subrequest, including those of workers, and is stricter than a render, which is
  judged by its document alone. The egress proxy judges what is not a document, because interception
  does not report all of it. A challenge is also found in HTML with a status of success. A `5xx`
  ends the session if it answers for a document. A frame or subrequest that merely fails does not.
- **No privileged surface or sensitive logs.** No page handle, JavaScript evaluation, cookie jar,
  or session handle is exposed to providers. Debug logs record only declared host, step number,
  HTTP status, phase enum, and aggregate block/denial counts.
- **Guaranteed cleanup.** Context, element handles, popup tracking state, and egress proxy are
  always cleaned up in `finally`.

## Non-goals

- **No CAPTCHA, challenge, login, authentication, or paywall bypass.** Challenges and refusals are
  reported immediately and trigger cooldown.
- **No external-host redirects, URL-shortener hops, or cross-host continuation outside
  `allowedHosts`.** Narrowly amended by [ADR 036](036-session-hops-navigation-and-subresources.md):
  Chromium still never loads a jump document outside `allowedHosts`; approved `redirectHops` resolve
  one HTTP redirect outside Chromium and open only a checked target inside `allowedHosts`. Approved
  `browserScripts` and `adHosts` subresources load as resources only, never as documents.
- **No cookie or credential sharing.** Cookies and credentials are never accepted from providers,
  exposed to providers, persisted across sessions, or copied across hosts.
- **No arbitrary JavaScript evaluation or persistent browser profiles.**
- **No automatic retries of interactive sessions.**

## Compatibility

Under [ADR 008](008-compatibility.md), additive contract capabilities receive a minor version bump,
and while the SDK is `0.x`, a minor version is breaking so that older hosts reject manifests
requiring the new capability before loading them. `@trickstarr/sdk` and
`@trickstarr/provider-testing` both move from `0.2.0` to `0.3.0`. Providers targeting this runtime
declare `"sdk": "^0.3.0"`.

## Alternatives

- **Expose Playwright `Page` or `BrowserContext` directly.** Rejected: prevents enforcing request,
  navigation, click, and byte invariants and couples providers to Playwright internals.
- **Add a patch version (`0.2.1`).** Keeps existing `^0.2.0` providers accepted without updating
  their range, but conflicts with ADR 008's rule that additive changes are minor versions and allows
  providers that need `browser-session` to declare an older range that older hosts accept.
- **Allow optional intermediate fallback hops outside `allowedHosts`.** Rejected: weakens host
  confinement and SSRF/egress guarantees.
- **Re-use browser contexts across calls.** Rejected: leaks cookies, storage, and state across
  calls.

## Consequences

- Providers needing bounded multi-step interaction on public pages within `allowedHosts` can opt in
  explicitly and test offline with `@trickstarr/provider-testing`.
- Operators can see `browser-session` in a provider's declared `capabilities.transports`.
- Existing `^0.2.0` providers must declare `"sdk": "^0.3.0"` to load on this server version. A
  server with an enabled one does not start (`PROVIDERS_INVALID`), rather than leave it out. Since
  [ADR 035](035-plugin-processes.md#start-and-shutdown), a managed one is left out and shown as `failed`. The runbook has the [order of an upgrade](../runbook.md#when-the-sdk-changes).
- `render` and `fetch` behave as before.
