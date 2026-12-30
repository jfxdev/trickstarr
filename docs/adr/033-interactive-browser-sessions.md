# ADR 033: bounded interactive browser sessions

Status: proposed

A provider can need to wait for a control that a public page enables and then read the document
that the control opens. Separate renders use separate contexts and cannot model that interaction.

Add the `browser-session` transport and optional `ScopedScraper.interact` method in SDK 0.2.1.
It accepts an initial GET and up to eight ordered steps. A step clicks a CSS-selected element
only when it is actionable. It can require a minimum real wait, expect one popup, and name the
expected HTTPS host, path prefix and visible selector. Only the final document is returned, as
status and HTML. An explicit index selects one element when a source publishes equivalent
controls. The default requires a unique match.

SDK 0.2.2 adds an optional `via` checkpoint to a step. The runtime accepts a direct navigation
to the expected destination or waits for one visible, unique link at the declared intermediate
host and path. It clicks only a link whose HTTPS address matches the step destination. A
subsequent automatic navigation can reach the expected document without clicking the fallback.
The checkpoint uses the same context, deadline, and network budgets as its step.

SDK 0.2.3 allows a checkpoint to name a single redirect through a separately approved
`redirectHops` triple. The source and destination are ordinary session hosts. The jump host
is excluded from the browser and ordinary scraper allowlists. Plugin approval shows the triple.

SDK 0.2.4 also accepts a jump on the checkpoint's own host when the manifest and step name
the same non-root path prefix. The prefix matches complete path segments. This keeps the
same single-GET and Location validation for a redirect endpoint that happens to share a
host with its checkpoint. Treating the clicked link as an unrestricted ordinary navigation
would allow the endpoint to choose a chain before the runtime verifies the final route.

The runtime requires a genuine click on the exact same-window anchor in the checkpoint's
main document. A Chromium isolated world pins that anchor, the document URL and the link's
effective address. The runtime suppresses only its native navigation and reads a single GET
response through the shared public dialer, with no browser cookies, credentials or referrer.
The hop uses the session's rate, deadline, request and byte budgets. A changed anchor, a
second use of the same URL, missing or ambiguous Location, non-redirect status or a Location
outside the step destination ends the attempt. Chromium receives only the checked destination
as a normal navigation through its original proxy. No jump-host HTML is loaded.

A session runs once in one browser slot and one new context. Its steps share the existing
governor, deadline, cancellation, rate, request, response and connection budgets. Each session
uses the existing sandbox and authenticated egress proxy for all page traffic. It permits
only read methods. Cross-host credentials are never copied: the proxy forwards only cookies
the browser scoped to the exact destination host and strips source Authorization and
cross-origin Referer. An origin retains its own cookies when the flow returns to it, until
the session closes. The proxy asks for identity encoding for sessions so that the byte budget
covers a popup's first response and resources before browser events report them.

The runtime exposes no page, JavaScript evaluation, cookie access or session handle. It closes
the browser context and proxy on success, refusal, deadline, cancellation or server shutdown.
Unrequested popups are closed. The session never follows a magnet through this API. Operators
still approve trusted plugin code and its declared hosts and transport. Debug diagnostics
record only a declared host, HTTP status, step number, phase and aggregate refusal counts.

SDK 0.2.5 lets a plugin declare exact external JavaScript assets in `browserScripts`. Each
entry names a declared top-level page host and an asset on a separate host. Plugin approval
shows every entry. The exception is useful when a page's published steps depend on an
asset that the ordinary host scope or ad filters would refuse. Adding that host to the
general allowlist would also authorize documents, frames, and ordinary scraper calls.

The renderer registers a one-use permit for an exact queryless GET from the top-level page.
The proxy consumes it only for a browser script request, forwards a minimal header set
without session credentials, and accepts a non-redirect JavaScript response without cookies.
The dialer, HTTPS, and the session's connection, request and byte limits still apply.
Requests from child frames and all other asset types keep the ordinary policy.

Existing `fetch` and `render` contracts stay available. A provider using the new capability
must declare an SDK range that starts at 0.2.1 or later. Providers already declaring
`^0.2.0` can run on these patch releases. A provider using `via` requires at least 0.2.2.
A redirect hop requires at least 0.2.3, or 0.2.4 for an approved path on the source host.
An exact pin to 0.2.0 still limits that provider to 0.2.0.
