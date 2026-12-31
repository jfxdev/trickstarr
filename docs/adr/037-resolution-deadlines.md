# ADR 037: resolution deadlines

Status: accepted

## Decision

`resolution.providerTimeoutMs` sets the deadline for one resolve call, including its wait in the shared
provider queue. Its ceiling is 60 seconds. An explicitly configured `search.providerTimeoutMs` still
applies to resolution when the new key is omitted, preserving version 1 configurations. With neither
key set, providers declaring `browser-session` get 50 seconds for resolution. Other providers keep
the 25-second default. Search, health and search diagnostics keep their current deadlines.

Every scraper operation has its own deadline, beginning before admission to the scraper queue. It is
capped by the time left in the provider call. For `interact` during resolution the default scraper
ceiling is 60 seconds, allowing the 50-second provider budget to be used. An explicitly configured
`scraper.deadlineMs` still limits every scraper operation. Fetch, render and interactive sessions in
other operations keep the existing default. A client disconnect or shorter caller deadline still
cancels all work. Clients and proxies may enforce their own shorter deadlines.

## Alternatives and consequences

Making all provider calls longer would increase HTTP slot occupancy and change search latency.
Reusing the whole-search deadline would still couple search and resolution. A separate queue timer
would change admission policy and could let total time exceed the operator's setting. One shared
queue and the existing rate and concurrency limits continue to apply to all operations.
