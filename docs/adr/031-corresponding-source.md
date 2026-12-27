# ADR 031: the source code of what is in the image

Status: accepted (issue #8). **Rewritten on 2026-12-27:** the source is offered, no longer published with each release.

## Context

The image contains 182 packages of Debian and 10 npm packages under the MPL-2.0. More than half of the Debian packages
mention a license of the GNU project. Whoever passes on their binaries owes the exact source code to those who get them
([what the licenses say](../licensing.md#what-the-licenses-ask-for)), also without commercial interest.

That is 1.5 GB in 626 files. Chromium alone is 690 MB. The first decision was to publish all of it next to each image: as an
artifact in GHCR, as files of the release on GitHub, and as an artifact of every run of CI. The first release spent 45 minutes on
the first of these uploads and was cancelled. Nobody had asked for any of these files.

## Decision

**The image says exactly what it is made of.** Its build writes every source package with its version from the database of
`dpkg` to `/licenses/debian-sources.txt`, also for rebuilds (`0.19.0-3+b8` comes from `0.19.0-3`) and for what Debian names in
`Built-Using` and `Static-Built-Using`: `tini` contains parts of an older C library than the one in the image. The build fails if
a package has no `copyright` file.

**Everybody can get it from where we got it.** `scripts/fetch-sources.sh` lets apt of the image download these versions from the same
dated archive of Debian, with its signature. For the MPL packages, [a table](../licensing.md#get-the-source-code) names the commits,
and `check:licenses` fails if one is missing.

**CI proves that it can be found,** for every image, in a few seconds: it downloads only the signed index, which has to
contain every version. An image without its source is not published.

**A written offer covers what a link does not.** The GPL-3.0 accepts the server of a third party with clear directions, and the
MPL-2.0 any reasonable way. The GPL-2.0 does not, but accepts [an offer](../licensing.md#written-offer) for three years. The page with
offer and directions is in the image, and the notes of every release link to it.

## Alternatives

- **Publish the source with each image,** as before. The safest reading of every license, at the price of 1.5 GB for each
  release, and of the code that keeps track of it.
- **Publish it once for each `DEBIAN_SNAPSHOT`,** by hand. Just as safe, and rarer, but Chromium changes every one or two weeks, and
  a forgotten upload would go unnoticed. Whoever wants it can still do it with the script; it would also settle the
  [remainder](../licensing.md#what-is-not-settled).
- **Only a link to Debian.** Not enough for the GPL-2.0.
- **The rule of the GPL-2.0 for non-commercial distribution** (§ 3c). Only for whoever got the program with a written offer, and
  Debian makes none.
- **An image without software under the GPL.** Chromium itself has parts under the LGPL, so a duty would remain.

## Consequences

- **The maintainer has to answer requests,** for three years after a version was last offered, also if the project ends.
- It depends on `snapshot.debian.org`. If that ends, the maintainer still owes the source. A
  [copy of one's own](../supply-chain.md#keep-the-offer) guards against that.
- For a few libraries under the LGPL-2.1 only, it is [open](../licensing.md#what-is-not-settled) whether an offer is enough.
- Whoever passes the image on cannot rely on our offer.
- That Debian names everything that was linked in statically is Debian's responsibility, and we cannot check it.
