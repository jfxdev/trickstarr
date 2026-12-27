# Licensing of the distributed artifacts

Trickstarr's own code is MIT licensed. This page covers what the container image and the npm packages
carry besides it. It records what was checked and is not legal advice.

## Container image

| Component                   | License                                                    | Where its text is in the image             |
| --------------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| Trickstarr                  | MIT                                                        | `/licenses/LICENSE`                        |
| Node.js and what it bundles | MIT and others                                             | `/licenses/node/LICENSE`                   |
| npm packages                | MIT, ISC, BSD-3-Clause, Apache-2.0, BlueOak-1.0.0, MPL-2.0 | `LICENSE` in each package, `node_modules/` |
| Bundled into the web UI     | MIT and ISC                                                | `/licenses/web/license.md`                 |
| Debian packages             | Various, mostly LGPL, MIT and BSD. **See below**           | `/usr/share/doc/<package>/copyright`       |
| Chromium, a Debian package  | BSD-3-Clause and others. **See below**                     | `/usr/share/doc/chromium-headless-shell/`  |
| EasyList and EasyPrivacy    | CC BY-SA 3.0. **See below**                                | `/licenses/licensing.md` (this page)       |

`pnpm check:licenses` fails on any production npm package whose license is not on the reviewed list
in `scripts/check-licenses.mjs`.

`@ghostery/adblocker` and its helpers are MPL-2.0. They are shipped unmodified, and npm has only their compiled files.
[Below](#get-the-source-code) is where their source is. `check:licenses` fails if one of them is missing there.

The page at `/docs` is Swagger UI 5.34.0 (Apache-2.0, Copyright 2020-2021 SmartBear Software Inc.), unmodified.
`@fastify/swagger-ui` contains it but not its notices, so these are in [`licenses/swagger-ui`](licenses/swagger-ui),
copied from `swagger-ui-dist` 5.34.0, and in the image in `/licenses/swagger-ui/`. **Whoever updates
`@fastify/swagger-ui` must update them, too.**

The web UI contains Vue, Vue Router, PrimeVue 4 (all MIT) and icons of Lucide (ISC; some come from Feather, MIT). The
symbol of Trickstarr is Lucide's `VenetianMask`, unmodified except for its stroke width. The build collects the
notices of everything that is in the bundle. **PrimeVue 5 and later need a paid license** and must not be used;
`check:licenses` refuses them.

Verified on 2026-12-26 with the archives from the registry, whose integrity matches the lockfile: `primevue`,
`@primevue/core` and `@primevue/icons` 4.5.5, `@primeuix/styled` 0.7.4, `@primeuix/styles` 2.0.3, `@primeuix/utils`
0.6.4, Vue's packages and `vue-router` 5.7.7 each contain the MIT license, and `@lucide/vue` 1.96.0 the ISC license. The
`LICENSE.md` of `primevue` 5.0.0 is the commercial PrimeUI license.

`BSD-2-Clause` is the license of `entities`, which the compiler of Vue uses while building. It is not part of the
bundle or the image.

`BlueOak-1.0.0` is a permissive license, used by helpers of `@fastify/static` (`glob`, `minimatch`, `lru-cache`
and others). It asks that whoever gets a copy also gets its text or a link to it: <https://blueoakcouncil.org/license/1.0.0>.

## Debian packages and Chromium

Everything from Debian comes from the component `main`, which only takes software that may be passed on, changed or not,
under Debian's [Free Software Guidelines](https://www.debian.org/social_contract). The packages are unmodified. The
image keeps the `copyright` file of each and the texts in `/usr/share/common-licenses/`.

### What the licenses ask for

Read in the texts that Debian's `base-files` 13.8+deb13u8 puts into the image, in `/usr/share/common-licenses/`:

| License          | For passing on binaries by download                                                                                                                                                                                         | Met by                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| GPL-2.0, § 3     | The source with it. "Offering equivalent access to copy the source code from the same place counts as distribution of the source code". Or a written offer, valid for three years                                           | The [download](#get-the-source-code), and the [offer](#written-offer)                                                            |
| GPL-3.0, § 6d    | "Equivalent access" to the source "through the same place", or on "a different server (operated by you or a third party)", with "clear directions next to the object code", for as long as needed                           | The download, linked from the notes of every release and from the image                                                          |
| LGPL-2.1, § 4, 6 | The source with the library, or "equivalent access to copy the source code from the same place". **No rule for a written offer in § 4.** A program that uses the library must leave it replaceable, and say that it uses it | The download, [with a remainder](#what-is-not-settled); shared libraries, and the source of what is linked statically; this page |
| LGPL-3.0, § 4    | As the GPL-3.0 for the library, and the same for programs that use it                                                                                                                                                       | As for the GPL-3.0                                                                                                               |
| MPL-2.0, § 3.2   | The source has to be available, and recipients have to be told how to get it                                                                                                                                                | The download, and the table below                                                                                                |
| All of these     | Their text and the copyright notices                                                                                                                                                                                        | `/usr/share/common-licenses/`, `/usr/share/doc/<package>/copyright`, `LICENSE` in each npm package                               |

**That Trickstarr is non-commercial changes none of this.** The GPL-2.0 has one easier rule for non-commercial distribution,
§ 3c, but only for whoever got the program with a written offer. Debian offers its source at the same place instead.

No package is under the AGPL: it is only named in the text of the MPL-1.1. The rules of the GPL-3.0 for devices ("User
Products", § 6) do not concern an image for download. Whoever sells a device with Trickstarr on it has to look at them.

### Get the source code

**Download it from the [releases of this repository](https://github.com/jfxdev/trickstarr/releases?q=%22Source+code%22).** The notes of
every version link to its source code. So does the image:

```sh
docker image inspect ghcr.io/jfxdev/trickstarr:<version> \
  --format '{{ index .Config.Labels "io.github.jfxdev.trickstarr.sources" }}'
```

There, everybody gets without an account:

- `sources.tar.00`, and further parts if it does not fit into one file: about 1.5 GB. Every Debian source package with
  Debian's patches and build scripts, as Debian signed it, and the MPL packages of the table below
- `sources.txt`, the list of all of it, as it is in the image as `/licenses/sources.txt`
- `SHA256SUMS` of both

```sh
sha256sum --check SHA256SUMS
cat sources.tar.* | tar --extract
dpkg-source --extract sources/tini_0.19.0-3.dsc      # the package dpkg-dev
```

**Many versions share one download,** because the packages change less often than Trickstarr. Its name is `sources-` and the SHA-256 of
`/licenses/sources.txt`, so the list proves that both belong together. The build of an image computes it, and no image is
published before CI has seen that the download is there.

**Version `2026.12.27`** has neither label nor link. It was built from the same pinned packages as the versions after it, and its
source code is [`sources-93c624a5…`](https://github.com/jfxdev/trickstarr/releases/tag/sources-93c624a555c87b69f257efa7fba32f5854525a6db984b1f877f6b05b571d9ad5).

**Straight from Debian and GitHub** the same files come with a [script](../scripts/fetch-sources.sh), which needs Docker and curl:
`scripts/fetch-sources.sh <image> <directory>`. Debian keeps all versions in its [dated archive](https://snapshot.debian.org).
Use the script from the tag of the version.

How the image is put together from the packages is in the `Dockerfile`, in the tag of this repository with the name of the
version, which is also in the label `org.opencontainers.image.version` of the image.

**npm packages under the MPL-2.0.** Each version was built from this commit:

| Packages                                                                                                                                                                | Source                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@ghostery/adblocker@2.20.3`, `@ghostery/adblocker-content@2.20.3`, `@ghostery/adblocker-extended-selectors@2.20.3`                                                     | [ghostery/adblocker](https://github.com/ghostery/adblocker/archive/6f0610bf5eec1f31c4975ce0e707cdf47023e5b5.tar.gz)   |
| `@ghostery/url-parser@1.3.1`                                                                                                                                            | [ghostery/url-parser](https://github.com/ghostery/url-parser/archive/d866962e2d65f03fc461425801b603d905cb4bbc.tar.gz) |
| `@remusao/guess-url-type@2.1.0`, `@remusao/small@2.1.0`, `@remusao/smaz@2.2.0`, `@remusao/smaz-compress@2.2.0`, `@remusao/smaz-decompress@2.2.0`, `@remusao/trie@2.1.0` | [remusao/mono](https://github.com/remusao/mono/archive/27c72bf6f12f8e500b19509eef5eb14445e6e2d5.tar.gz)               |

**Whoever updates one of them must update the table,** from which the build of the image takes the list.
`npm view <package> gitHead` names the commit; compare it with the tag of its repository.

### Written offer

**The maintainer of Trickstarr will give anybody who asks a complete, machine-readable copy of the source code that corresponds
to the software under the GPL, the LGPL or the MPL in any version of the image `ghcr.io/jfxdev/trickstarr`,** on a medium customarily
used for software interchange, for no more than the cost of physically passing it on. The offer holds for three years from
the last day on which that version was offered for download. To take it up, open an
[issue](https://github.com/jfxdev/trickstarr/issues) that names the version.

The offer comes in addition to the download, also for the versions before there was one. It covers what this repository
publishes, including the images that CI keeps for some days as artifacts of its runs. How the maintainer can keep it is in
[Supply chain](supply-chain.md#keep-the-source-code).

### Passing it on

**Whoever passes the image on,** for example in a registry of their own, has the same duties, and this offer does not meet them
for others. Give the source with it: the download above contains all of it. A link to our copy may not be enough, see the
[table above](#what-the-licenses-ask-for). A local build has the version `0.0.0-dev`, and nobody offers its source but whoever passes it on.

### What the maintainer has decided

These are decisions about how to meet the duties, not legal advice, and no lawyer has reviewed them.

1. **The source code is published once for each set of packages,** as a release of its own on GitHub, where also the releases of
   Trickstarr are. An archive for each release was tried, and stopped the first one (2026-12-27). An offer alone replaced it for
   some hours, but the LGPL-2.1 has no rule for that. [ADR 031](adr/031-corresponding-source.md) has the alternatives.
2. **Debian's record is enough.** For what is linked into a package statically we rely on `Built-Using` and
   `Static-Built-Using`. **Caveat:** Chromium names nothing there, although parts of the Rust compiler's library are in it.
   Those are under permissive licenses.

### What is not settled

**Whether GitHub's releases are "the same place" as its container registry.** The LGPL-2.1 (§ 4) and the GPL-2.0 (§ 3) ask for
"equivalent access to copy the source code from the same place". Both are at GitHub, belong to this repository, need no account and
cost nothing, and each version links to its source code. The addresses are different, though: `github.com` and `ghcr.io`. We take
that for equivalent access, but neither license defines the words, and nobody has confirmed it.

This matters where neither a written offer nor the GPL-3.0's rule for other servers can be used, because a notice does not
allow later versions of the LGPL-2.1. Read on 2026-12-27 in all 182 `copyright` files, that is so for `libaudit`, `libmpg123` and `libseccomp`,
and for parts of Perl and Chromium. In the 53 files that a program cannot read there is none: 8 of them name a GNU license, each
in a version "or later", or without one. What a `copyright` file does not say, we do not know.

**Images from before the source code was published.** `2026.12.27` could be downloaded with only the offer and directions to
Debian's archive. For the libraries above that was probably not enough. Its source code is published now, and the offer
holds. Whether that heals it is a question for a lawyer.

**The copy is at GitHub only.** The duty stays with whoever offers the image, also if a release is deleted or GitHub ends the
service. The [offer](supply-chain.md#keep-the-source-code) would then have to be met in another way.

**Patents,** for example on video and audio formats in Chromium and its libraries. Nobody has investigated which patents
could concern the codecs in the image, in which countries, or whether passing the image on needs a license. No lawyer has
looked at it. That Debian distributes the same packages is no permission for anybody else, and what this page says about
licenses is about copyright.

**The maintainer accepts this risk.** Until 2026-12-27 the question held back the image. On that day the maintainer decided to
publish with the question open. The decision rests on this:
Trickstarr is a non-commercial open source project, primarily for personal use. It does not rest on any finding about patents.

- **It is not a clearance.** It does not say that no patents apply, that no license is needed, or that anybody is immune.
  Nor does it say that a project without commercial interest is exempt.
- **It changes no duty.** Source code, notices and everything else on this page stay as they are.
- **It speaks for nobody else.** Whoever passes the image on, or uses it in a business, has to look at this themselves.
- **It can be taken back,** for example after a claim. A [required reviewer](supply-chain.md#when-something-goes-wrong) stops further images. What is
  published already has to be deleted from GHCR as well.

### The browser

**The browser is Debian's `chromium-headless-shell`.** Its `copyright` file, read on 2026-12-26 for 156.0.8078.159-1~deb13u1,
puts Chromium under the BSD-3-Clause license, which allows redistribution in binary form with the notice, and lists the
licenses of what it contains. The image has that file. Some parts are under the LGPL, and its source can be
downloaded like that of all packages.

### Why not Google's build

`playwright-core` would download Google's _Chrome for Testing_ headless shell, and the image had that before its first
release. It was replaced on 2026-12-26, because the right to pass it on is **not established**. That anyone can download it, or
that other projects publish it, grants no such right. Checked for version 161.0.8219.4:

| Source                                                                        | What it says                                                                                                 |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `LICENSE.headless_shell` in the archive                                       | Chromium's BSD-3-Clause license, and the notices of its dependencies                                         |
| `ABOUT` in the same archive                                                   | "Google Chrome. Copyright 2026 Google LLC. All rights reserved", and refers to the terms at `chrome://terms` |
| [Chrome's additional terms](https://www.google.com/chrome/terms/), 2025-09-30 | Apply to "the executable code version of Chrome". Say nothing about passing it on                            |
| Google's general terms, <https://policies.google.com/terms>                   | **Not read:** could not be reached from where this was checked                                               |
| An official statement on redistributing Chrome for Testing                    | **None found**                                                                                               |

Developers and CI still download it from Google for tests, which passes nothing on. **It must not get into the image
again** without written confirmation from Google that is recorded here. The comparison of the browsers is in
[ADR 012](adr/012-container-distribution.md#the-browser).

## EasyList and EasyPrivacy

The image contains `easylist.txt` and `easyprivacy.txt` by **The EasyList authors
(<https://easylist.to/>)**, passed on under the
[Creative Commons Attribution-ShareAlike 3.0 Unported](https://creativecommons.org/licenses/by-sa/3.0/)
license. They are separate files in `/app/apps/server/assets/filters/vendor/`, byte for byte as
published in the `ghostery/adblocker` repository at the commit named in `filters.lock.json`, and they
stay under their own license. The MIT license of Trickstarr does not cover them.

Checked on 2026-12-25 at <https://easylist.to/pages/licence.html>, which both files name as their
license: unless noted otherwise, the contents of the EasyList repository are licensed under
GPL-3.0-or-later **and** CC BY-SA 3.0-or-later, and may be used under either, with "The EasyList authors
(https://easylist.to/)" credited where required. The page names EasyPrivacy among the lists this covers.
Other lists that the repository links to can have other terms; none of them is included.

Whoever passes on the image, or an image built on it, must keep this notice. Whoever changes the lists
must say so and offer the result under the same license.

The lists are not committed to this repository. Outside a container, `pnpm filters:fetch` downloads
them.

## Redis

Not part of the image. `docker/compose.yaml` names the official image of Redis 8 for an optional profile, and Docker
downloads it from Docker Hub for whoever turns that on. Redis 8 is offered under RSALv2, SSPLv1 or AGPL-3.0, which are
not permissive. Whoever passes Redis on, or offers it as a service, must check these.

## npm packages

`@trickstarr/sdk` and `@trickstarr/provider-testing` contain only code from this repository and include
its MIT license. Their dependencies are installed from the registry, not bundled. A plugin bundle
**does** include its dependencies, so its author is responsible for their notices.
