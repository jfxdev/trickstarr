# Supply chain and releases

Every push to main is released automatically once all checks have passed. What has been published is
on the page of [releases](https://github.com/jfxdev/trickstarr/releases), and at npm. The first version of the application is `2026.12.27`.

## What is pinned

| Input                           | Pinned by                      | Where                              |
| ------------------------------- | ------------------------------ | ---------------------------------- |
| Node.js and Debian base images  | Digest                         | `Dockerfile`                       |
| Debian packages                 | Archive snapshot               | `DEBIAN_SNAPSHOT` in `Dockerfile`  |
| Chromium, a Debian package      | Exact version in that snapshot | `CHROMIUM_VERSION` in `Dockerfile` |
| pnpm                            | SHA-256                        | `Dockerfile`                       |
| npm packages                    | Lockfile, no install scripts   | `pnpm-lock.yaml`                   |
| Filter lists                    | Commit and SHA-256             | `filters.lock.json`                |
| Source code of the packages     | SHA-256 of its list            | `SOURCE_SET` in `Dockerfile`       |
| Source code of MPL packages     | Commit                         | [Licensing](licensing.md)          |
| GitHub Actions                  | Commit                         | `.github/workflows/`               |
| BuildKit, SBOM generator, Trivy | Digest                         | `scripts/container-*.sh`           |
| Seccomp profile                 | Digest of the upstream profile | `tests/integration/`               |

The same commit gives the same image digest, if it is built from a fresh clone and without a cache. `weekly.yml` checks that. Attestations contain build
times, so the digest of the index around them differs; `scripts/container-digest.sh` prints the one
that must not.

## What is checked

`release.yml` runs the same jobs for pull requests and for main. `weekly.yml` looks for what goes wrong without a change; nothing
waits for it, and it can be started by hand.

| Check                                                                        | When                       | On a finding                 |
| ---------------------------------------------------------------------------- | -------------------------- | ---------------------------- |
| Format, lint, types, dependencies, tests with coverage, size                 | Every change               | Fails                        |
| `pnpm audit` on production (moderate) and all (high) packages                | Every change, weekly       | Fails                        |
| `pnpm check:licenses`, `pnpm check:packages`, `pnpm test:pack`               | Every change               | Fails                        |
| Trivy on the image: fixable HIGH and CRITICAL, and secrets                   | Every change, weekly       | Fails                        |
| Every package in the image has its notices, and its source code is published | Every change, weekly       | Fails                        |
| Smoke test, with a planted secret that must not reach the image or log       | Every change               | Fails                        |
| [Acceptance](final-acceptance.md) of the image, as an operator runs it       | Every change               | Fails                        |
| Browser tests of the scraper, with the browser of the image                  | Every change               | Fails                        |
| Prowlarr, Sonarr and Radarr                                                  | Every change               | Fails                        |
| `pnpm check:browser`                                                         | Every change; main, weekly | Warns; fails on main, weekly |
| The same commit gives the same image                                         | Weekly                     | Fails                        |

**The packages inside the web UI are not in the SBOM,** because the image contains only the compiled files. `pnpm audit`
and `check:licenses` cover them, and `/licenses/web/license.md` in the image lists them with their versions.

**Chromium is a Debian package,** so it is in the SBOM and Trivy knows its problems. But Trivy only fails for those that
somebody has rated HIGH or CRITICAL, and that can take days. `check:browser` does not wait for it: it fails before a
release if Debian has had a newer Chromium for more than 7 days, or no new one for 45 days, because then Debian may have
stopped. The sandbox and the network policy limit what an unknown problem can do.

**Problems without a fix do not fail the scan.** Debian lists more of these than Ubuntu did, see
[ADR 012](adr/012-container-distribution.md#the-browser).

## Keep it current

**Debian packages and the browser.** Do this when Trivy or `check:browser` reports something:

1. Set `CHROMIUM_VERSION` to the version of Debian that `pnpm check:browser` names.
2. Set `DEBIAN_SNAPSHOT` to a time after that version came out. A snapshot has only one version of Chromium, so the build
   fails if the two do not belong together.
3. Build the image. That fails and names the new `SOURCE_SET`. Set it, and build again.
4. Smoke-test the image, and run `scripts/container-browser-tests.sh` with it.
5. [Publish the source code](#publish-the-source-code), or CI fails.

**Base images.** Replace tag and digest: `docker buildx imagetools inspect node:<version>-trixie`. A new image of Debian can change
`SOURCE_SET`, too.
Node.js 26 is the production baseline: an LTS release, supported until April 2029.

**Upgrade `playwright-core`.** It can move without the browser, as long as the browser tests in the image pass. If they do
not, stay on the old version until Debian has a newer Chromium. `pnpm test` uses the browser that Playwright downloads,
so run both.

## Build and test an image

```sh
scripts/container-build.sh image.tar
skopeo copy oci-archive:image.tar docker-daemon:trickstarr:local
node scripts/container-smoke.mjs trickstarr:local
scripts/container-browser-tests.sh trickstarr:local    # needs `pnpm install`
```

`docker compose build` is enough to run it; the script adds the pinned BuildKit, SBOM and provenance.

## Release

[ADR 030](adr/030-continuous-release.md) explains the decisions. Nobody chooses a version, creates a tag or approves a
run. A push to main starts `release.yml`:

1. All checks run. The image is built once, with its version, and everything after that uses this archive.
2. _Publish the image_ creates the tag in Git, uploads the tested archive as `ghcr.io/jfxdev/trickstarr:<version>` with SBOM and
   provenance, attests it, moves `latest`, and creates the release on GitHub with generated notes.
3. _Publish the packages_ uploads the tested tarballs of `packages/sdk` and `packages/provider-testing` to npm, if it does not have
   their versions. Neither of the two jobs waits for the other.

The application has the UTC date as its version: `2026.12.26`, and for further releases on that day `2026.12.26.1`,
`2026.12.26.2` and so on. Pushes during a release are released together, as one version. **The packages have SemVer.** To publish
one, change the version in its `package.json`, and `SDK_VERSION` with that of the SDK. The toolkit needs a new version whenever
the SDK gets one. If a package changes without a new version, CI warns and npm keeps what it has.

The logic is in [`scripts/release.sh`](../scripts/release.sh), and its tests in `tests/release`.

### Set up once

Only the maintainer can do this, and no program checks it.

1. **Protect main:** _Settings, Rules, New branch ruleset_ for `main`. Require a pull request and the checks _Quality_
   (three times), _Web UI (WebKit)_, _Image (amd64)_, _Acceptance (amd64)_, _Packages, licenses and advisories_ and
   _Torznab applications_. Block force pushes and deletion.
2. **Protect the versions and the source code:** a tag ruleset for `refs/tags/[0-9]*` and `refs/tags/sources-*` with _Restrict updates_ and _Restrict deletions_, active
   with an empty bypass list and no excluded tags. Do not restrict creation, or the workflow cannot create tags.
3. **Environment:** create `release`. Under _Selected branches and tags_ add `main` and nothing else.
4. **Immutable releases:** turn them on in the settings of the repository, before the source code is published. Then nobody can
   change its files. The first release, `2026.12.27`, came before that.
5. **Actions:** leave the default permissions of the token at reading. The workflows ask for what they need.
6. **npm:** see below.
7. **GHCR:** after the first release, make the package `trickstarr` public. Until then, `docker pull` may be refused, although
   the release on GitHub names the image. Check that the package is linked to this repository, and that
   `docker pull ghcr.io/jfxdev/trickstarr:<version>` works without signing in.
8. **Reports of vulnerabilities:** turn on _Private vulnerability reporting_ in the security settings.
   [SECURITY.md](../SECURITY.md) points there.

#### The first version on npm

npm lets a package trust a workflow only after the package exists, so the pipeline cannot create one. Until then it warns and
publishes no package. Once, with an account of the organization `trickstarr` that has two-factor authentication:

1. For each package, publish an empty placeholder from an empty directory, not a real version. `package.json` needs only
   `name`, the version `0.0.0` and `"description": "Placeholder"`: `npm publish --access public --tag placeholder`.
2. For each package, add a trusted publisher in its settings: GitHub Actions, `jfxdev/trickstarr`, workflow `release.yml`,
   environment `release`. **Allow it to run `npm publish`.** npm asks for this permission separately, and one that only
   allows `npm stage publish` is not enough. Disallow tokens. The same with npm 11.15 or later, except for the tokens:
   `npm trust github <package> --file release.yml --repo jfxdev/trickstarr --env release --allow-publish`.
3. Start _CI and release_ by hand for main, or wait for the next push. A run between the first two steps fails in
   _Publish the packages_, which holds up nothing else.
4. After the first real versions, deprecate the placeholders: `npm deprecate <package>@0.0.0 "Placeholder"`.

The real versions then all come from the pipeline, with provenance.

### When something goes wrong

Look at the failed run of _CI and release_ on main.

| What failed                         | What to do                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A check, by coincidence             | _Re-run failed jobs._ Everything that needs them follows                                                                                        |
| A check, for a reason               | Fix it in a new commit. The image was not published. The packages may have been: look at _Publish the packages_ before you reuse their versions |
| _Publish the image_                 | _Re-run failed jobs_ within 7 days, while the archive is kept. It goes on where it stopped, and never replaces an image                         |
| `… belongs to …`                    | Another commit got the number in the meantime. _Re-run all jobs_ for a new one                                                                  |
| `… is an image of …`                | Somebody uploaded it to GHCR by hand. Find out who, delete it, and repeat the job                                                               |
| _Publish the packages_              | _Re-run failed jobs._ Versions that npm has are skipped. The image is not affected                                                              |
| `The source code can be downloaded` | [Publish it](#publish-the-source-code), then _Re-run failed jobs_. If it was there before, find out who changed it. Do not go around the check  |
| `set SOURCE_SET to …`               | The packages in the image have changed. Set it in the `Dockerfile`, and publish the source code                                                 |
| `has no source code of …`           | Record the commit that the new version was built from in the [table](licensing.md#get-the-source-code)                                          |
| `is published with other content`   | Raise the version of the package                                                                                                                |

- **Withdraw a release:** versions do not change, so revert the commit. The next release becomes `latest`. Until then,
  operators can pin the version before it.
- **Stop all releases:** add yourself as a required reviewer to the environment `release`. Checks go on, and nothing is published
  that you do not approve.
- **Roll back an instance:** set `TRICKSTARR_IMAGE` to an earlier version or digest. See
  [Plugin management](plugin-management.md) for what a downgrade means for `/data`.

### Publish the source code

The [licenses](licensing.md#what-the-licenses-ask-for) ask for the source code of the packages in the image. It is a release of its own,
and all versions with the same packages share it. **Most releases need nothing.** Only a change of `SOURCE_SET` in the
`Dockerfile` does, which comes with new Debian packages or a new version of an MPL package. Then CI fails until the maintainer has
run this once, before the pull request is merged:

```sh
docker build --tag trickstarr:sources .                # of the branch that changes SOURCE_SET
scripts/source-set.sh publish trickstarr:sources
```

It needs Linux, Docker, `gh` signed in with the right to create releases, and 4 GB in `$TMPDIR`. It downloads 1.5 GB from Debian and
GitHub, uploads them as a draft, compares the digests that GitHub computes, and publishes. If the set is there, it only checks it.
If it was interrupted, run it again. Afterwards repeat the failed job of the pull request.

`scripts/source-set.sh check` looks after the set of the commit, in CI and [weekly](../.github/workflows/weekly.yml): that everybody can
download each file, that the list is the right one, and that GitHub has the digests of `SHA256SUMS`. It transfers a few kB.

Measured on 2026-12-27 for the first set, with 196 Debian packages and 3 archives of MPL packages in a file of 1.54 GB:

| Step                      | Time                                                | When              |
| ------------------------- | --------------------------------------------------- | ----------------- |
| Download, verify and pack | 0:29 in a data center; at home, the time for 1.5 GB | Once for each set |
| Upload                    | Not measured. 1.5 GB take 10 minutes with 20 Mbit/s | Once for each set |
| Check in CI               | About 1 s, with a stand-in for GitHub               | Every change      |

### Keep the source code

- **Never delete a release `sources-…`** while anybody can get an image that refers to it, and not in the three years after that, for
  which the [offer](licensing.md#written-offer) holds. With immutable releases, the name of a deleted one cannot be used again.
- **The weekly check covers the newest set only.** The settings above protect the older ones.
- **Requests** come as issues. The answer is the link, or the files on a medium for whoever cannot download them.
- **The three years start when a version is no longer offered.** Deleting old versions from GHCR lets them start.

### Verify a release

```sh
gh attestation verify oci://ghcr.io/jfxdev/trickstarr:<version> --repo jfxdev/trickstarr
docker buildx imagetools inspect ghcr.io/jfxdev/trickstarr:<version> --format '{{ json .SBOM }}'
docker buildx imagetools inspect ghcr.io/jfxdev/trickstarr:<version> --format '{{ json .Provenance }}'
npm audit signatures         # where the packages are installed
```

### Compatibility

The notes of each release name the SDK of its server. The [table in ADR 008](adr/008-compatibility.md#compatibility-matrix)
says what fits together.

### Before and after

On 2026-12-27 the first version of this pipeline was replaced ([why](adr/030-continuous-release.md#what-was-removed)). Before is
commit `b5774a2`, with the runs of its [checks](https://github.com/jfxdev/trickstarr/actions/runs/52128800459) and its cancelled
[release](https://github.com/jfxdev/trickstarr/actions/runs/52130213003).

|                                                               | Before                                                           | After                                                                                                                         |
| ------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Workflows                                                     | 6, with 807 lines and 17 jobs                                    | 2, with 409 lines and 12 jobs                                                                                                 |
| Release logic                                                 | 18 files, 2,840 lines of TypeScript                              | 1 file, 117 lines of shell                                                                                                    |
| Its tests                                                     | 9 files, 2,701 lines                                             | 1 file, 275 lines                                                                                                             |
| Builds of the image for each release                          | 2, after that of the pull request                                | 1, after that of the pull request                                                                                             |
| Source code uploaded for each release                         | 1.5 GB twice, and 1.5 GB per CI run                              | None                                                                                                                          |
| Checks from the push to main until something can be published | 23:31: _Candidate_ 11:18, then _Release_ 12:13                   | 7:16, measured on the [pull request](https://github.com/jfxdev/trickstarr/actions/runs/52153467616), which runs the same jobs |
| Publishing                                                    | Cancelled after 45:15 of uploading source code, before the image | 1:15 in the [first release](https://github.com/jfxdev/trickstarr/actions/runs/52157183307), 8:56 with its checks              |
