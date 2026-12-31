# ADR 040: timeline of the last session, and exact ad hosts

Status: accepted (requested by the maintainer, as an exception to the feature freeze of the MVP); the manifest field
needs SDK 0.5.0. Extends [ADR 025](025-provider-diagnostics.md) and
[ADR 036](036-session-hops-navigation-and-subresources.md).

## Context

An operator could see that a session had failed, with a code, but not where. The steps were in the log, and only at the
level `debug`. A plugin that needs one ad host had to declare it as a suffix, which also approves everything below it.

## Decision

**Timeline.** The runtime keeps the documents of the last browser session of each provider: step, phase, hostname,
status, and milliseconds since the one before. A failed session ends with an entry without a status. The diagnostics of
a provider return it as `session`, and the web UI lists it.

- An entry has these five fields and no others. Paths, queries, content, cookies, tokens and links never get into it, so
  nothing has to be removed later. Hostnames are declared ones, which the operator has approved. A document of any other
  host ends the session without an entry of its own.
- It keeps the 32 latest entries of a session, one session for each provider and 100 providers, in memory only.
- It has the access rules of the other diagnostics: the operator password or a session, never the API key. It writes
  nothing to the log.
- A call that never got to a page, for example because the source rests, leaves the former timeline.

**Exact ad hosts.** An entry of `adHosts` has either `suffix`, which means what it did, or `host`, which covers exactly
that name. `host` has the same validation, and must not be a declared host. It may be a parent of one, as it does not cover
anything below. The review of a plugin shows which of both it is.

## Alternatives

- **Several sessions, or a history on disk.** More to protect, for a question about what just happened.
- **Paths without queries.** They hold release names and tokens at some sources.
- **`exact: true` next to `suffix`.** A name that contradicts its value, and older hosts would refuse it all the same.
- **Reading a suffix without a dot as exact.** Changes what installed plugins mean.

## Consequences

Two sessions of one provider at once leave the timeline of the one that ended last. A plugin with `host` needs
SDK 0.5.0, and older hosts refuse its manifest.
