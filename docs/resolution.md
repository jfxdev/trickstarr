# Resolving releases

How server code turns a release into a magnet link or torrent metadata. The reasons are in
[ADR 015](adr/015-artifact-resolution.md). Clients use the
[REST API](api.md) or [Torznab](torznab.md).

```ts
const { items } = await application.search.search({ query }, { signal });
const outcome = await application.resolution.resolve(items[0].id, { signal });
if (outcome.ok) {
  outcome.value.artifact; // { type: 'magnet', uri, ... } or { type: 'torrent', bytes, ... }
  outcome.value.guid; // the same as that of the release in the search
  outcome.value.identity; // `verified` for torrent metadata, `declared` for a magnet link
  outcome.value.infoHashes; // { v1, v2 }, one of which may be null
  outcome.value.searchMetadata; // `merged`, or `unavailable` if what the search knew is gone
  outcome.value.conflicts; // where search and resolution disagree
} else {
  outcome.error; // { code, message, retry? }
}
```

- `resolve` never rejects. It accepts the `id` of a release or of an alternative, and nothing else.
- Abort `signal` to give up. The [resolve deadline](#settings) includes waiting for a provider slot.
- `error.message` is safe to show.
- **Do not log or store an artifact.** Its trackers may carry the credentials of a user of the source.
- **Trackers, web seeds and peers in an artifact are untrusted.** Do not open them.

## Errors

| Code                                    | Meaning                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| `INVALID_REFERENCE`                     | Not an ID of this server, sealed with an earlier API key, or refused by the provider |
| `EXPIRED_REFERENCE`                     | Search again                                                                         |
| `UNKNOWN_PROVIDER`, `VERSION_MISMATCH`  | The plugin was removed or replaced. Search again                                     |
| `PROVIDER_DISABLED`, `PROVIDER_STOPPED` | The provider cannot be called now                                                    |
| `NOT_FOUND`                             | The source no longer has it                                                          |
| `INVALID_ARTIFACT`                      | Malformed, ambiguous, beyond a limit, or of another category                         |
| `UNSUPPORTED_ARTIFACT`                  | Torrent metadata of an unknown version                                               |
| `IDENTITY_MISMATCH`                     | The artifact does not have the info hash that was declared                           |
| `EXPIRED_ARTIFACT`                      | The provider returned an artifact whose time was over                                |
| `CANCELLED`, `TIMEOUT`                  | `signal` was aborted, or the time ran out                                            |
| Others                                  | As for any [provider call](provider-execution.md)                                    |

The server log names the rule behind an `INVALID_ARTIFACT`, never the value.

## Settings

```yaml
resolution:
  providerTimeoutMs: 50000 # optional override, accepts 1 to 60000 ms
  referenceTtlSeconds: 86400 # 604800, how long the ID of a release can be resolved
```

REST, the UI and Torznab downloads use the same resolution deadline, including calls into a plugin process.
If the override is absent, an explicit `search.providerTimeoutMs` in an existing file still applies to resolve.
Without either setting, resolution gets 50 seconds for providers declaring `browser-session` and 25 seconds
for other providers. Search has a separate whole-search deadline.

The scraper uses the shorter of the time still available to the provider and its own request or session deadline,
which includes its network queue. Its default is 30 seconds, with up to 60 seconds for `interact` during resolve.
An explicit `scraper.deadlineMs` caps every transport. The caller can cancel sooner, including by disconnecting.
Client and reverse-proxy timeouts apply independently. See [ADR 037](adr/037-resolution-deadlines.md).

IDs survive a restart. Rotating `TRICKSTARR_API_KEY` ends all of them, and so does updating a plugin for its own.

`application.counters.snapshot()` counts resolutions by result (`resolution/verified`,
`resolution/IDENTITY_MISMATCH`), those that shared a call (`resolution-coalesced`) and their time.

## Limitations

- A magnet link is checked for its form only. Whether it leads to the release is unknown.
- Torrent metadata is checked without the payload. Whether its hashes are those of any file, and whether both
  versions of a hybrid mean the same content, is unknown ([ADR 015](adr/015-artifact-resolution.md#piece-layers)).
- Version 2 torrents without `piece layers` are refused.
- Torrent metadata is returned byte for byte, with the trackers and web seeds it contains.
- Some old torrents with unsorted keys are refused.
- What a search knew about a release is lost with a restart, after a refusal of the source, or earlier if memory is
  short. The artifact then has only the metadata that the provider returns with it, and `searchMetadata` says so.

## For the API (#7)

What the service does not do, and the API therefore has to:

- **Never publish `ref`.** Clients recognize a release by `guid` and resolve its `id`
  ([ADR 017](adr/017-release-identity.md)). Publish both for each alternative too.
- **Accept cursors in a body.** They can take tens of kilobytes, and up to 1 MiB.
- **Accept the ID in a body** or allow for 4,096 characters, and never write it, a cursor, a URL with one of them, or
  an artifact to a log.
- **Bound concurrent requests.** Waiting calls are bounded by `search.queueSize`, but each finished resolution may
  hold 5 MiB until the client has read it. Checking the largest metadata blocks the process for up to about a
  quarter of a second ([measurements](adr/015-artifact-resolution.md#measurements)).
- **Send artifacts with `Cache-Control: no-store`** and as an attachment of a fixed type. Torrent bytes and magnet
  links may carry the passkey of the operator at the source, which is what makes them work, so they are returned
  unchanged. They are for the one authenticated client only.
- **Abort `signal`** when the client disconnects, and apply a deadline of its own.
- **Publish `searchMetadata` and `identity`** as they are. `declared` must not be shown as a verification.
- Do not fetch, redirect to or preview trackers, web seeds or `artworkUrl`.
