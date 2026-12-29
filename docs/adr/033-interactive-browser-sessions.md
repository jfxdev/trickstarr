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

Existing `fetch` and `render` contracts stay available. A provider using the new capability
must declare an SDK range that starts at 0.2.1 or later. Providers already declaring
`^0.2.0` can run on either patch release. An exact pin to 0.2.0 still limits that provider to
0.2.0, as before.
