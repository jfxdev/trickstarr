# ADR 032: private registries

Status: accepted (requested by the maintainer, without an issue). Extends [ADR 019](019-plugin-artifact-sources.md), and
opens one narrow exception in [ADR 006](006-network-security.md). [ADR 033](033-registry-version-listing.md) adds a list of versions.

## Context

Personal providers are not for the public. They live in private repositories of a Forgejo, and in its npm registry, often
in a home network and behind a certificate of its own. Until now only the public npm, public releases on GitHub and
uploads could deliver a plugin, and declarative mode could not take an upload at all.

ADR 019 refused "any registry or URL", because it needs credentials and turns the server into a client for whatever an
operator, or somebody with their session, asks for. ADR 006 refused a switch for private networks, because it is one
setting away from having no policy. Both reasons still hold. So the question is what can be opened without giving them up.

The network policy keeps out attackers who control a source: their pages, redirects and DNS. It does not keep out a
plugin, which is trusted code in the same process.

## Decision

**The configuration file names the registries,** at most ten, in managed and declarative mode:

```yaml
plugins:
  registries:
    - id: forge
      url: https://git.lan.example/api/packages/owner/npm/
      privateAddresses: [192.168.1.20]
      caFile: /etc/trickstarr/forge-ca.pem
```

A selection names one by its ID: `{ type: npm, registry: forge, package: '@owner/plugin', version: 1.2.3 }`. **No request can
add, change or describe a registry,** so a stolen session reaches only what the operator has configured, and only to look
up packages.

### No fallback

A selection without `registry` means the public npm, as before. One with `registry` means that registry and no other. If
the package is not there, the answer is `PACKAGE_NOT_FOUND`. Asking the public registry then would let anybody deliver
code by publishing a private name there (dependency confusion). An unknown ID is refused before anybody is contacted, and
the ID `npm` does not exist.

### Integrity

Nothing changes: one exact version, a SHA-512 digest from the registry, and the digest of the archive that the operator
approves or pins. A registry without the first is refused. A registry of one's own does not get more trust, because its
operator, or whoever took it over, could replace a package as well.

For a private registry the document of the whole package is read, and not that of one version. Forgejo has none for one
version, and npm itself relies on nothing else. The limit of 2 MiB stays.

### Credentials

- **Only a bearer token,** from `TRICKSTARR_REGISTRY_<ID>_TOKEN` or a file that `TRICKSTARR_REGISTRY_<ID>_TOKEN_FILE`
  names, under the rules of [ADR 007](007-configuration-and-persistence.md#secrets). The YAML file has no field for it, and
  a URL with a user or password is refused.
- **Forgetting it stops the start.** A registry that needs none says `authentication: none`, and a token for such a
  registry is refused, too. The name of a variable is easy to misspell, and the first refusal could come months later.
- **It belongs to one origin:** scheme, host and port. The host has one port, all requests go through a client that knows
  only this host, and a URL of an archive on another host or port is refused before anything is sent.
- **It is sent by one function** and held in an object that prints, serializes and logs as `[redacted]`. It is not part of
  the settings, so nothing that shows settings can show it. Errors have a code and a fixed text, and never what a registry
  answered.
- **It is not kept.** The lockfile and backups have the host of the registry as the origin of a version, as they always had
  for npm. ID, port and path are not recorded, so the format of the lockfile did not change and older versions can read it.

### Redirects

A description is never redirected (ADR 019). An archive may be redirected three times **within the same origin.** Anywhere
else ends in `DESTINATION_REFUSED`, before a connection. Taking the token off and going on would protect the token, but
would let a registry, or whoever answers for it, choose a destination in the network of the operator. The price: a
registry that hands out signed URLs of an object store does not work until it delivers the files itself.

### Private addresses

**The default is the same as for everybody else: only public addresses.** `privateAddresses` opens single addresses or small
networks for one registry:

- At most eight entries, in 10/8, 172.16/12, 192.168/16, 100.64/10 or fc00::/7, and none wider than /24 or, with IPv6, /64.
  That is the network of a household or of a few containers. `0.0.0.0/0` or `10.0.0.0/8` stop the start.
- **Never** loopback, link-local or the metadata services of clouds, also where these are inside a private range. This is
  checked again for each address that a name resolves to, and does not depend on the entries.
- Every address of a name has to be public or listed, and the connection goes to the address that was checked. DNS can
  therefore not lead anywhere that was not opened.
- Only the configured host and port, only HTTPS, only `GET`.

**No source gets this.** Only Gardarr has the same rules for an address of its own ([ADR 041](041-gardarr-integration.md)). A dialer has its policy from the start. That of the scraper, which serves all providers and
Chromium, is a constant that accepts public addresses only. The policy with private addresses is made in one module of the
plugin sources, and lint keeps everything else from importing it. A provider that declares the host of the registry is
refused like for any other private address, and an integration test shows it.

### Certificates

TLS is always verified. `caFile` replaces the authorities of the system for this one registry. It does not add to them, so
a private authority cannot vouch for npm or a source, and a public one not for this registry.

### Failures

Each registry has its own client and governor, with the limits of ADR 003. A refused token leads to a cooldown for this
registry and changes nothing else. Neither readiness nor searches depend on it. In declarative mode, a registry that is
missing leaves the last good set in service (ADR 024). Installed plugins start without any registry, and safe mode contacts
none.

## Trust boundaries

| Who                              | May                                                                  | May not                                                            |
| -------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Operator of the host             | Name registries, open addresses, set tokens                          | Turn off TLS, digests or the approval                              |
| Operator in the UI or API        | Select a package of a configured registry                            | Add a registry, see its path or token                              |
| API key                          | Nothing of this                                                      | See that a registry exists                                         |
| The registry                     | Deliver bytes, which are checked against a digest and never run      | Redirect elsewhere, choose a destination, get another token        |
| DNS                              | Name public addresses, and those that were opened                    | Lead to anything else                                              |
| Pages, sources, honest providers | Use the scraper                                                      | Reach a private address                                            |
| **An enabled plugin**            | **Everything that the process may, also read the token and secrets** | Nothing prevents it. [ADR 010](010-plugin-format.md) says the same |

Because of the last line, give the server a token that can only read packages.

## Alternatives

- **Reading `.npmrc`.** Known to everybody, but it configures npm, which is not involved here: mappings of scopes that
  change where a name leads, expansion of variables, passwords and keys, switches that turn off TLS.
- **Mapping scopes to registries.** Shorter selections, but where code comes from would depend on a setting elsewhere.
  Forgetting the mapping would ask the public registry for a private name.
- **The URL and the token in the request or the web UI.** No restart for a new registry. It would need encrypted storage of
  secrets, and make the server a client for any address.
- **One switch for private networks.** See above.
- **Trusting the configured host with any address.** Simple, and safe as long as nobody else controls the DNS of the name.
  Then it opens all of the network, including the metadata service.
- **Following redirects elsewhere without the token.** See above.
- **Basic authentication, client certificates.** Forgejo and the other common registries take bearer tokens. Can be added.
- **Plain HTTP in a home network.** The token and the code would travel unprotected. A certificate of one's own is enough.
- **Archives of releases on Forgejo.** They have no digest that Forgejo publishes. Its registry does the same job better.

## Consequences

- The token is in the memory of the process. Whoever can read that, or the environment of the container, has it.
- Changing a registry or a token needs a restart, as all settings do.
- The address of a registry has to be stable, or the network has to be listed.
- A package whose document is larger than 2 MiB cannot be selected. Remove old versions, or upload the archive.
- An upstream proxy is not supported, as before.
- Two registries on the same host cannot be told apart in the list of installed versions, which shows only the host.
- The web UI has the choice of a registry only if there is one. It grew by 0.2 kB, within its budget.
