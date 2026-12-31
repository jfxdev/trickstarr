# Plugins from a private registry

Trickstarr can install plugins from a private registry that speaks the protocol of npm. This page shows it with
[Forgejo](https://forgejo.org). [ADR 032](adr/032-private-registries.md) has the reasons for the rules below.

**A plugin is trusted code with the rights of the server, also if it is your own.** It can read the token of the registry and
every other secret that is in a file. So give Trickstarr a token that can only read packages, and prefer
[a variable](container.md#secrets-and-plugins) to the file that the example below uses.

## Set up Forgejo

1. **Create an organization with the visibility _Private_** and keep the providers in it. In Forgejo, the owner decides who
   sees a package, and not the repository: **a package of a public user or organization is public, even if its
   repository is private.**
2. **Use HTTPS.** Trickstarr does not use plain HTTP. A certificate of your own authority is fine.
3. **Check `ROOT_URL`** in `app.ini`. Forgejo writes it into the address of every archive, so it has to have the same host
   and port as `url` below.
4. **Leave `SERVE_DIRECT` off** for packages, if Forgejo keeps them in an object store. Otherwise it redirects to that
   store, and Trickstarr does not follow.
5. **Create two access tokens,** under _Settings → Applications_:

   | For        | Permission                  | User                                     |
   | ---------- | --------------------------- | ---------------------------------------- |
   | Trickstarr | `package`: _Read_           | One of its own, that may only read there |
   | CI         | `package`: _Read and write_ | One that may publish in the organization |

## Tell Trickstarr

```yaml
version: 1
plugins:
  mode: managed # or declarative
  registries:
    - id: forge
      url: https://git.lan.example/api/packages/my-org/npm/
      # Only if the name leads to a private address:
      privateAddresses: [192.168.1.20]
      # Only for a certificate of your own authority:
      caFile: /etc/trickstarr/forge-ca.pem
```

| Key                | Meaning                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `id`               | Up to 32 of `a-z`, `0-9` and single hyphens, starting with a letter. Selections use it. Not `npm`                |
| `url`              | HTTPS, with a host name that has a dot. No IP address, user, password or query. Another port than 443 is allowed |
| `authentication`   | `bearer` unless set. `none` for a registry that needs no token                                                   |
| `privateAddresses` | Up to 8 private addresses, or networks no wider than `/24` (IPv6: `/64`). **List as little as possible**         |
| `caFile`           | Absolute path of a PEM file. Its authorities **replace** those of the system, for this registry only             |

At most ten registries. Manual mode refuses them. Loopback and link-local addresses and the metadata services of clouds can
never be opened. What you open is for this registry only: neither the scraper nor a provider gets it.

**The token** is in `TRICKSTARR_REGISTRY_FORGE_TOKEN`, or in a file that `TRICKSTARR_REGISTRY_FORGE_TOKEN_FILE` names. For the
ID `my-forge` it is `TRICKSTARR_REGISTRY_MY_FORGE_TOKEN`. It never goes into the YAML file, and the server does not start
without it.

With Compose, put the token in `docker/secrets/forge_token`, [readable for user 10001](container.md#secrets-in-files), and
use this as `docker/compose.registry.yaml`:

```yaml
services:
  trickstarr:
    environment:
      TRICKSTARR_CONFIG_FILE: /etc/trickstarr/trickstarr.yaml
      TRICKSTARR_REGISTRY_FORGE_TOKEN_FILE: /run/secrets/forge_token
    volumes:
      - ./trickstarr.yaml:/etc/trickstarr/trickstarr.yaml:ro
      - ./forge-ca.pem:/etc/trickstarr/forge-ca.pem:ro
    secrets: [forge_token]

secrets:
  forge_token:
    file: ./secrets/forge_token
```

```sh
docker compose -f docker/compose.yaml -f docker/compose.registry.yaml up -d --wait
```

**To rotate the token,** create a new one, change the file, restart, and revoke the old one. Installed plugins do not need
the registry.

## Install

**Managed mode.** Under **Plugins → Install**, choose npm and then the registry. With the API, name it in the source:

```json
{ "type": "npm", "registry": "forge", "package": "@my-org/my-provider", "version": "1.0.0" }
```

The rest is [as with every other source](plugin-management.md#the-administrative-api): preview, approve the digest, enable,
restart.

### Find a version

In the dialog, enter the package and choose **Find versions** beside **Exact version**. Choosing one from the list fills in the field, and
you can always type a version yourself. With the API:

```sh
admin "$api/plugin-versions" \
  --json '{"source": {"type": "npm", "registry": "forge", "package": "@my-org/my-provider"}}'
```

```json
{
  "registry": "forge",
  "package": "@my-org/my-provider",
  "versions": [
    { "version": "0.1.10", "prerelease": false, "installable": true, "installed": false },
    { "version": "0.1.9", "prerelease": false, "installable": true, "installed": true }
  ],
  "truncated": false
}
```

- The newest version comes first, by SemVer. There are at most 100, and `truncated` says that older ones are missing.
- `installable` is `false` if the registry shows no single SHA-512 digest of the version. The preview can still refuse others.
- `installed` means that you have this version from this host, **with the same digest.**
- **The list approves nothing.** Preview and approval stay as they are.
- Trickstarr asks the registry only when you do. It never looks for updates, lists no packages, and cannot list the public npm.

[ADR 033](adr/033-registry-version-listing.md) has the reasons.

### Declare it

**Declarative mode.** The pipeline below prints the three digests:

```yaml
plugins:
  desired:
    - id: my-provider
      version: 1.0.0
      enabled: true
      trusted: true
      manifestSha256: '1111111111111111111111111111111111111111111111111111111111111111'
      artifactSha256: '2222222222222222222222222222222222222222222222222222222222222222'
      archiveDigest: '3333333333333333333333333333333333333333333333333333333333333333'
      source: { type: npm, registry: forge, package: '@my-org/my-provider', version: 1.0.0 }
```

**Without `registry`, a package comes from the public npm.** Trickstarr never looks in one registry for what is missing in
another, so nobody can deliver a plugin by publishing your private name elsewhere.

## Publish with Woodpecker

A minimal pipeline for a provider in a repository of its own. It assumes the layout of
[External providers](external-providers.md#build), with `package.json` like this:

```json
{
  "name": "@my-org/my-provider",
  "version": "1.0.0",
  "type": "module",
  "files": ["manifest.json", "plugin.mjs"],
  "scripts": {
    "build": "esbuild plugin.ts --bundle --platform=node --format=esm --outfile=plugin.mjs"
  }
}
```

`.npmrc`, which contains no secret and is committed. Only your scope goes to Forgejo; the SDK comes from the public npm:

```ini
@my-org:registry=https://git.lan.example/api/packages/my-org/npm/
//git.lan.example/api/packages/my-org/npm/:_authToken=${NPM_TOKEN}
```

`.woodpecker/publish.yaml`:

```yaml
when:
  - event: tag

steps:
  - name: build
    image: node:24
    commands:
      - npm ci --ignore-scripts
      - npm test
      - npm run build

  - name: publish
    image: node:24
    environment:
      NPM_TOKEN:
        from_secret: forgejo_npm_token
    commands:
      - node -e 'const v = require("./package.json").version; if (process.env.CI_COMMIT_TAG !== "v" + v || require("./manifest.json").version !== v) throw new Error("tag, package.json and manifest.json differ")'
      - mkdir -p dist
      - npm pack --ignore-scripts --pack-destination dist
      - sha256sum manifest.json plugin.mjs dist/*.tgz
      - npm publish ./dist/*.tgz --ignore-scripts
```

1. Add the token for CI as the secret `forgejo_npm_token` of the repository, **only for the event _Tag_.**
2. Raise the version in `package.json` and `manifest.json`, and push the tag `v1.0.0`.
3. Take the digests from the log of the pipeline, and pin or approve them.

- **The token is only in the last step,** which runs no code of a dependency.
- Whoever may push a tag can publish. Protect the tags `v*` in Forgejo.
- Forgejo refuses a version that exists. Never delete a version to publish it again: Trickstarr refuses other content under
  a version that it has.
- If your authority is not public, the image needs its certificate: set `NODE_EXTRA_CA_CERTS` in the last step to the path
  of a PEM file in the repository.
- Woodpecker replaces `${NAME}` in the pipeline before a shell sees it. Write `$NAME` or `$${NAME}` there.

## If it does not work

The answer and the log have a code, and never what the registry said.

| Code                         | Look at                                                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SECRETS_INVALID` at startup | The token is missing, or has characters that no token has. The message names the variable                                                                                           |
| `CONFIG_INVALID` at startup  | The message names the entry under `plugins.registries`. Addresses that are too wide or not private are refused                                                                      |
| `SOURCE_REFUSED`             | The token: expired, without permission for packages, or of a user who may not see the organization. The registry is left alone for some minutes after that; a restart ends it       |
| `PACKAGE_NOT_FOUND`          | Name and version, and the owner in `url`                                                                                                                                            |
| `SELECTION_INVALID`          | There is no registry with this ID                                                                                                                                                   |
| `DESTINATION_REFUSED`        | The name leads to an address that is not in `privateAddresses`; **every** address of the name has to be, IPv6 as well. Or `ROOT_URL` or `SERVE_DIRECT` lead to another host or port |
| `SOURCE_UNAVAILABLE`         | Nobody answers, or the certificate does not fit: `caFile`, name and expiry                                                                                                          |
| `INTEGRITY_MISSING`          | The registry shows no SHA-512 digest. Forgejo does                                                                                                                                  |
| `TOO_LARGE`                  | The description of the package has more than 2 MiB. Delete old versions, or upload the archive                                                                                      |

Look at the addresses from inside the container, since its DNS may differ:

```sh
docker compose -f docker/compose.yaml exec trickstarr node -e \
  'require("node:dns").lookup("git.lan.example", { all: true }, console.log)'
```

## Tested with

Forgejo 16.0.3, by `tests/integration/real-forgejo.test.ts`: a private organization, publishing with npm, listing versions, both
modes, update and rollback, and refusals. It is optional and does not run in CI. To run it, name a Forgejo program:

```sh
TRICKSTARR_TEST_FORGEJO=/path/to/forgejo pnpm exec vitest run --project node tests/integration/real-forgejo.test.ts
```

It starts a throwaway server on the loopback address, and needs `openssl`, `npm` and `tar`. Other registries should work if
they have the document of a package, `dist.integrity` with SHA-512, and bearer tokens. They are not tested.
