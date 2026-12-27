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

| License          | For passing on binaries by download                                                                                                                                                | Met by                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| GPL-2.0, § 3     | One of: the source with it or at the same place; "a written offer, valid for at least three years, to give any third party" the source, for no more than the cost of passing it on | The [written offer](#written-offer)                                                                |
| GPL-3.0, § 6d    | Access to the source, also on "a different server (operated by you or a third party)", with "clear directions next to the object code", for as long as needed                      | Debian's archive; this page, which is in the image and linked from every release                   |
| LGPL-2.1, § 4, 6 | The source with the library or at the same place. A program that uses the library must leave it replaceable, and say that it uses it                                               | The offer and the archive, [with a remainder](#what-is-not-settled); shared libraries; this page   |
| LGPL-3.0, § 4    | As the GPL-3.0 for the library, and the same for programs that use it                                                                                                              | As for the GPL-3.0                                                                                 |
| MPL-2.0, § 3.2   | The source has to be available, and recipients have to be told how to get it                                                                                                       | The table below                                                                                    |
| All of these     | Their text and the copyright notices                                                                                                                                               | `/usr/share/common-licenses/`, `/usr/share/doc/<package>/copyright`, `LICENSE` in each npm package |

**That Trickstarr is non-commercial changes none of this.** The GPL-2.0 has one easier rule for non-commercial distribution,
§ 3c, but only for whoever got the program with a written offer. Debian offers its source at the same place instead.

No package is under the AGPL: it is only named in the text of the MPL-1.1. The rules of the GPL-3.0 for devices ("User
Products", § 6) do not concern an image for download. Whoever sells a device with Trickstarr on it has to look at them.

### Get the source code

**Debian packages.** `/licenses/debian-sources.txt` in the image names every source package in its exact version, also of
rebuilds and of what was linked in statically. Debian keeps them all in its [dated archive](https://snapshot.debian.org), with
its patches and build scripts. This downloads them, about 1.5 GB, and checks them against Debian's signature:

```sh
scripts/fetch-sources.sh ghcr.io/jfxdev/trickstarr:<version> sources
dpkg-source --extract sources/tini_0.19.0-3.dsc      # the package dpkg-dev
```

It needs only Docker and [the script](../scripts/fetch-sources.sh). For a single package, look it up at
<https://snapshot.debian.org/source/>. No image is published before CI has found all of them in Debian's signed index.
How the image is put together from the packages is in the `Dockerfile`, in the tag of this repository with the name of the
version, which is also in the label `org.opencontainers.image.version` of the image.

**npm packages under the MPL-2.0.** Each version was built from this commit:

| Packages                                                                                                                                                                | Source                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@ghostery/adblocker@2.20.3`, `@ghostery/adblocker-content@2.20.3`, `@ghostery/adblocker-extended-selectors@2.20.3`                                                     | [ghostery/adblocker](https://github.com/ghostery/adblocker/archive/6f0610bf5eec1f31c4975ce0e707cdf47023e5b5.tar.gz)   |
| `@ghostery/url-parser@1.3.1`                                                                                                                                            | [ghostery/url-parser](https://github.com/ghostery/url-parser/archive/d866962e2d65f03fc461425801b603d905cb4bbc.tar.gz) |
| `@remusao/guess-url-type@2.1.0`, `@remusao/small@2.1.0`, `@remusao/smaz@2.2.0`, `@remusao/smaz-compress@2.2.0`, `@remusao/smaz-decompress@2.2.0`, `@remusao/trie@2.1.0` | [remusao/mono](https://github.com/remusao/mono/archive/27c72bf6f12f8e500b19509eef5eb14445e6e2d5.tar.gz)               |

**Whoever updates one of them must update the table.** `npm view <package> gitHead` names the commit; compare it with the tag
of its repository.

### Written offer

**The maintainer of Trickstarr will give anybody who asks a complete, machine-readable copy of the source code that corresponds
to the software under the GPL, the LGPL or the MPL in any version of the image `ghcr.io/jfxdev/trickstarr`,** on a medium customarily
used for software interchange, for no more than the cost of physically passing it on. The offer holds for three years from
the last day on which that version was offered for download. To take it up, open an
[issue](https://github.com/jfxdev/trickstarr/issues) that names the version.

It covers what this repository publishes, including the images that CI keeps for some days as artifacts of its runs. How the
maintainer can keep it is in [Supply chain](supply-chain.md#keep-the-offer).

### Passing it on

**Whoever passes the image on,** for example in a registry of their own, has the same duties, and this offer does not meet them
for others. Give the source with it, for example with the script above, or make an offer of your own. A local build has the version
`0.0.0-dev`, and nobody offers its source but whoever passes it on.

### What the maintainer has decided

These are decisions about how to meet the duties, not legal advice, and no lawyer has reviewed them.

1. **Releases do not carry the source code.** An archive of 1.5 GB for each release and each build of CI was tried, and stopped the
   first release (2026-12-27). It is offered as above instead. [ADR 031](adr/031-corresponding-source.md) has the alternatives.
2. **Debian's record is enough.** For what is linked into a package statically we rely on `Built-Using` and
   `Static-Built-Using`. **Caveat:** Chromium names nothing there, although parts of the Rust compiler's library are in it.
   Those are under permissive licenses.

### What is not settled

**Libraries under the LGPL-2.1 without "or any later version".** Its § 4 asks for the source with the library or at the same
place, and has no rule for a written offer or the server of a third party. Where a notice allows later versions, as that of the C
library does, the LGPL-3.0 can be used, which has one. Read on 2026-12-27 in those `copyright` files that a program can read (129
of 182), it is missing for `libaudit`, `libmpg123` and `libseccomp`, and for parts of Perl and Chromium. For these, the offer goes as far
as § 3 allows, which lets anybody use the GPL-2.0 for a copy instead, but asks to change the notices for that. **Whether the
offer is enough for them is open.** Whoever wants to be sure has to put their source next to the image.

**Debian's archive is not ours.** The duty stays with whoever offers the image, also if `snapshot.debian.org` is slow, changes or ends.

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
licenses of what it contains. The image has that file. Some parts are under the LGPL, and its source is offered like that
of all packages.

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
