# External providers

A provider connects Trickstarr to exactly one source. Real providers are separate projects with their
own license and maintainers; this repository contains only synthetic examples.

**A plugin is not sandboxed.** It runs in a process of its own, but with the rights of the server: it can read the server's
files, [secrets in files](container.md#secrets-and-plugins) included, and can bypass the SDK. Verification proves that a plugin is the one you
chose, not that it is safe. Only use sources you are authorized to access.

## Write one

Depend on `@trickstarr/sdk` and your own code only. `@trickstarr/provider-testing` is a development
dependency. `npm view @trickstarr/sdk versions` shows what npm has; `0.0.0` is only an empty placeholder. As long as there is
no real version, build and pack both from this repository:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @trickstarr/sdk --filter @trickstarr/provider-testing exec pnpm pack --pack-destination /path/to/tarballs
```

Depend on the two files in your own project. The testing package also depends on the SDK, which pnpm
would look for in the registry, so point it to the same file in your `pnpm-workspace.yaml`:

```yaml
packages: ['.']
overrides:
  '@trickstarr/sdk': file:/path/to/tarballs/trickstarr-sdk-<version>.tgz
```

[A minimal provider](minimal-provider.md) shows the least that a provider needs.
[`tests/external-consumer`](../tests/external-consumer) is a complete example that CI builds outside the
workspace and takes from a search to a verified artifact. [`providers/mock`](../providers/mock) shows more
kinds of content and tests.

```text
manifest.json     plain data, shipped next to the bundle
plugin.ts         default export: defineProvider({ manifest, search, resolve, health })
fixtures/ tests/  recorded or invented responses, conformance scenarios
README.md         scope, authorization, hosts, limits, fixture origin and license
```

Import the manifest, so that the file and the code cannot disagree. The server compares the two and
refuses a plugin whose manifests differ.

```ts
import { defineProvider, providerManifestSchema } from '@trickstarr/sdk';
import manifest from './manifest.json' with { type: 'json' };

export default defineProvider({
  manifest: providerManifestSchema.parse(manifest),
  // search, resolve, health
});
```

The [SDK reference](../packages/sdk/README.md) describes the manifest, data and errors.

- Call `assertActive(context)` first, and reach the source only through `context.scraper`.
- Public controls that require a continuous browser context use the opt-in `browser-session`
  transport (SDK `0.3.0`). Use bounded click steps with expected destinations inside `allowedHosts`.
  Never automate authentication, paywall or challenge evasion, or fake ad impressions/clicks.
  SDK `0.4.0` ([ADR 036](adr/036-session-hops-navigation-and-subresources.md)) adds `via` checkpoint
  links on declared pages, `via.redirect` with manifest `redirectHops` (one checked HTTP redirect
  resolved outside Chromium; the jump document never loads in Chromium), declarative `navigate`
  steps inside `allowedHosts`, and manifest-declared `browserScripts`/`adHosts` subresources. All
  three are visible to the operator during plugin approval and require `"sdk": "^0.4.0"`.
  SDK `0.5.0` ([ADR 038](adr/038-session-values-and-results.md)) adds paths into nested JSON, attributes of
  the document as values, a final document as JSON or text, and exact `adHosts`.
  See [ADR 034](adr/034-interactive-browser-sessions.md) and
  [ADR 036](adr/036-session-hops-navigation-and-subresources.md).
- Return one bounded page per call. Do not retry, schedule or start background work.
- The server caches your pages. For anything else worth keeping, use `context.cache`: in memory only,
  values up to 256 KiB, for at most a day, and gone after a restart or a new version.
- Keep unknown values `null`. Report rate limits, refusals and challenges; never work around them.
- Reject references and cursors you did not issue.
- **Use the same reference for the same release,** in every search and in every version of the plugin, for example
  its number at the source. Clients recognize releases by what the server derives from your ID and the reference
  ([ADR 017](adr/017-release-identity.md)). Leave out whatever changes: positions, times, session IDs. If the form
  of your references has to change, all of your releases look new once, so mention it in the release notes.
- Return from `resolve` everything that `search` said about the release. The server may have forgotten it.
- Return from `resolve` a magnet link or the torrent metadata itself, byte for byte as the source has it.
  What is malformed, or does not have the info hash you declared, is refused. See
  [Resolving releases](resolution.md).
- Report changed markup as `PARSE_FAILED`, so that it is not mistaken for a network failure.
- Do no work at import time. The plugin has ten seconds from the start of its process until it is ready.
- Handle every promise. A rejection that nobody catches ends the process, and with it all calls that are running. So does more than
  128 MB of heap, or a loop that does not yield for ten seconds. The server starts it again [a few times](plugin-management.md#when-a-plugin-does-not-run).
- Keep nothing important in variables. They are gone when the process is started again.
- Use `context.logger`. What you print to the console is dropped. The environment is empty, and the working directory is `/`.
- Return plain data: what cannot be written as JSON is refused. Bytes are allowed where the SDK has them.

## Test

Run the [conformance checks](../packages/provider-testing/README.md) against fixtures for a normal,
an empty, a malformed and a changed response. They need no network. Keep a test against the real
source optional and out of CI. Remove personal data, cookies and tokens from recorded fixtures.

## Build

The artifact is one ES module with every dependency, including the SDK, inside it:

```sh
esbuild plugin.ts --bundle --platform=node --format=esm --outfile=plugin.mjs --metafile=meta.json
```

The module is loaded from memory. Relative, package and remote imports fail, `import.meta.url` is not
a file, and there are no neighboring files to read. In `meta.json`, the `imports` of the output must
be empty or start with `node:`.

Release `manifest.json` and `plugin.mjs` with their digests, and never replace released files:

```sh
sha256sum manifest.json plugin.mjs
```

For [managed installation](plugin-management.md#where-plugins-come-from), also release both files in a `.tgz` archive,
side by side, at the top or in one directory. Other files are ignored; links and special files are refused.

```sh
npm pack --ignore-scripts                             # with "files": ["manifest.json", "plugin.mjs"]
tar -czf plugin-1.0.0.tgz manifest.json plugin.mjs    # or attach this to a GitHub release
sha256sum *.tgz                                       # publish this as well, not only next to the file
```

At most 16 MiB, 64 MiB unpacked and 1000 entries. `package.json` is not read: nothing in it is installed or run, so the
bundle must be self-contained.

For providers of your own that are not for the public, [Plugins from a private registry](private-registries.md) has a
pipeline that publishes to Forgejo.

## Compatibility

`sdk` in the manifest is the range you have tested, with an upper bound. While the SDK is `0.x`, each
minor version may break providers. For a single SDK line, use a range such as `^0.5.0`.
The server refuses an incompatible plugin
before running it. With an enabled one it starts without it in managed mode, and not at all in the others. Release a version for a new SDK early, because
operators need it [when they upgrade](runbook.md#when-the-sdk-changes). See [ADR 008](adr/008-compatibility.md).

### Test a range across SDK lines

An HTTP-only provider can claim `>=0.3.0 <0.5.0` if the same `manifest.json` and `plugin.mjs` work on
both hosts, and `<0.6.0` once they also work on a host with SDK 0.5. Pin each released host commit in CI and build the packages from its lockfile when npm
does not carry them. Build the plugin once against the oldest SDK you claim. Share the resulting two
files, with their digests, across the CI jobs for each host.

In every job, use the host's real SDK and matching `@trickstarr/provider-testing` version to typecheck
the provider and run `runProviderChecks` with its bundled module and fixtures. Install the same pinned
files on that host and exercise search, resolve and health through the official server. Keep the artifacts
identical between jobs. If a field or capability needs a newer host, raise the lower bound and verify the
remaining range. The manifest and transport schemas are still enforced by each host.

Run `pnpm test:sdk-matrix` in a full Trickstarr clone for the HTTP fixture example. Its
[matrix script](../scripts/sdk-matrix.mjs) builds the released hosts and checks one artifact on them and on the workspace.

## Install a plugin

This is the manual way. [Managing plugins](plugin-management.md) describes the plugin store and its API.

1. Put both files in their own directory:

   ```text
   /plugins/external/manifest.json    at most 128 KiB
   /plugins/external/plugin.mjs       at most 10 MiB
   ```

2. Allow it by digest, and enable it. Compare the digests with those the author published.

   ```yaml
   version: 1
   plugins:
     directory: /plugins # or TRICKSTARR_PLUGIN_DIR; absolute
     allow:
       - id: external
         path: external # relative to the directory; defaults to the ID
         manifestSha256: <sha256 of manifest.json>
         artifactSha256: <sha256 of plugin.mjs>
   providers:
     external: { enabled: true, config: {} }
   ```

3. Restart. In this mode, plugins are only read at startup. [Managed mode](plugin-management.md#turn-on-managed-mode) needs no restart.

Mount the directory read-only; the server never writes to it. Symbolic links below it are refused.
Plugins that are not listed are ignored.

To update, install the new version, change the digests and restart. IDs that clients got for the former version can
no longer be resolved; a new search gives new ones, with the same GUIDs. To keep the old one for a
rollback, give each version its own `path`, such as `external/1.1.0`. To stop using a plugin, set
`enabled: false`; to remove it, delete both entries.

## When startup fails

A listed plugin that cannot be verified stops the server, even if it is disabled, and no plugin runs.

| Code                 | Cause                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| `DIRECTORY_INVALID`  | The plugin directory is unset, relative or unreadable                   |
| `DUPLICATE_ID`       | The ID is allowed more than once                                        |
| `UNSAFE_PATH`        | `path` is not a plain relative path, or a symbolic link is involved     |
| `NOT_FOUND`          | A file is missing                                                       |
| `UNREADABLE`         | A file cannot be read or is not a regular file                          |
| `TOO_LARGE`          | A file exceeds its limit                                                |
| `DIGEST_MISMATCH`    | A file is not the one you allowed. Find out why before changing the pin |
| `MANIFEST_MALFORMED` | `manifest.json` is not a JSON object                                    |
| `ID_MISMATCH`        | The manifest declares another ID                                        |

These are reported as `PLUGINS_INVALID`. `PROVIDERS_INVALID` means that the files are genuine but the
manifest, SDK range, configuration or the module itself is not acceptable: it throws, ends its process, is no provider or is not ready within ten seconds. In managed
mode, another SDK range or a failing module [only stops the plugin](plugin-management.md#when-a-plugin-does-not-run).

## Deprecate

Set `deprecation` in the manifest and release a new version. The server still loads it and logs a
warning. Announce a removal date and, if there is one, the replacement.
