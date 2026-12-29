# ADR 033: listing the versions of a package in a private registry

Status: accepted (requested by the maintainer, without an issue). Extends [ADR 019](019-plugin-artifact-sources.md) and
[ADR 032](032-private-registries.md), and adds one operation to [ADR 023](023-administrative-api.md).

## Context

An installation names one exact version. For the public npm and GitHub the operator reads it from a public page. For a
private registry they have to sign in to Forgejo and look it up, each time that a pipeline has published something.

ADR 019 refused a catalog, tags such as `latest` and automatic updates, and the documentation said that there is no search.
The reasons were that nobody else than the operator should decide which code runs, and that the server should not become a
client for whatever somebody asks for. Both still hold.

The server already reads what is needed: for a private registry, an installation reads the document of the whole package, with all
versions and their digests (ADR 032).

## Decision

**An operator can ask one configured private registry for the versions of one package that they name.** Nothing else is
listed, and nothing is asked without a request of the operator.

`POST /admin/v1/plugin-versions`, and the same below `/ui/api`:

```json
{ "source": { "type": "npm", "registry": "forge", "package": "@plugins/minimal" } }
```

```json
{
  "registry": "forge",
  "package": "@plugins/minimal",
  "versions": [
    { "version": "0.1.10", "prerelease": false, "installable": true, "installed": false },
    { "version": "0.1.9", "prerelease": false, "installable": true, "installed": true }
  ],
  "truncated": false
}
```

It is a `POST`, although it changes nothing here, because it sends a request with a token to somebody else. So it needs the
header against other sites, like a preview.

### What it does not change

- **Listing approves nothing.** An installation still takes an exact version, a SHA-512 digest from the registry and the
  digest of the archive that the operator approves. No answer of this operation is accepted in place of one of them.
- **No `latest`, no range.** The newest version is first in the list, and is not chosen for anybody.
- **`registry` is required.** The public npm cannot be listed, and never stands in for a private registry. An unknown ID is
  refused before anybody is contacted.
- **No new way to the network.** The request, the token, the certificate authorities, the policy for addresses, the governor
  and the limit of 2 MiB are those of an installation. So are the two places for acquisitions, the two minutes, the
  cancellation and the error codes.
- In declarative mode the answer is `PLUGINS_DECLARATIVE`, and in manual mode `PLUGINS_NOT_MANAGED`, as for a preview.

### What is in the list

- **Exact versions only.** A key of the document that could not be selected for an installation is left out. Nothing else
  that the registry wrote gets into the answer: no URL, tag, description or date.
- **Newest first,** by the precedence of SemVer and not by the date of publication, so `0.1.10` comes before `0.1.9`.
- **At most 100.** `truncated` says that older ones are missing. Any version can still be typed.
- **`installable` is false** if the document does not describe the version, or not with exactly one SHA-512 digest. An
  installation refuses it for the same reason. `true` is no promise: whether the archive is where it may be, and what is in
  it, is only known after a preview.
- **`installed` is true** if a version in the store has this package, host, version **and digest** as its origin. A version that was
  published again with other content is therefore not shown as installed.

### In the web UI

**Find versions** is beside **Exact version**, once a private registry is chosen. Choosing a version only fills in the field, which can
always be edited by hand, also if listing fails. Opening the dialog asks nobody. Another registry or package takes the list
away, because it would no longer belong to what is in the form.

## Alternatives

- **Listing the packages of a registry.** Forgejo has an API for that, but it is not the protocol of npm, and it would be the catalog that
  ADR 019 refused. The operator knows the name of their provider.
- **Listing the public npm as well.** Versions are on a public page. Its documents are often larger than 2 MiB, and it is not where the
  problem is.
- **`latest` or a range in a selection.** The registry would decide what is installed, and a preview and an installation
  could mean different versions.
- **Looking for updates from time to time.** Would use the token without anybody asking for it, and lead to a notice that invites to
  update without reading. An update stays a decision.
- **A `GET` with a query.** Would not need the header, so another site could make the browser of an operator cause requests to the registry.
- **`semver` as a dependency of the server.** Only the order is missing, which takes a few lines for versions that the SDK has
  already found to be exact. An SDK that compares versions would be a new public contract for one list.

## Consequences

- Whoever has the password can see which versions a configured registry has of a package whose name they know. They
  could find that out before, one preview at a time.
- A listing takes one of the two places, and one request of the burst of eight that a registry gets.
- A package whose document is larger than 2 MiB can be neither listed nor installed.
- Two registries on the same host cannot be told apart in the store (ADR 032), so `installed` may refer to the other one. The digest
  is the same, and with it the content.
