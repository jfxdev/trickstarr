# ADR 031: the source code of what is in the image

Status: accepted (issue #8). **Changed on 2026-12-27 by issue #64:** the source code is published once for each set of packages, and no longer
only offered in writing. The [history](#what-was-tried) is below.

## Context

The image contains 182 packages of Debian and 10 npm packages under the MPL-2.0. More than half of the Debian packages
mention a license of the GNU project. Whoever passes on their binaries owes the exact source code to those who get them
([what the licenses say](../licensing.md#what-the-licenses-ask-for)), also without commercial interest.

That is 1.5 GB in 628 files. Chromium alone is 690 MB. A release should take less than ten minutes, and there can be several a day.
The packages change only with `DEBIAN_SNAPSHOT`, the base image or an MPL package, so every week or two.

A written offer is enough for the GPL-2.0, and a link to Debian for the GPL-3.0. The LGPL-2.1 has neither rule for libraries: its § 4 asks for
the source with them, or for equivalent access at the same place. `libaudit`, `libmpg123`, `libseccomp` and parts of Perl and
Chromium allow no later version of it.

## Decision

**One release on GitHub for each set of packages.** It is called `sources-<digest>`, is marked as no version of Trickstarr, and never
becomes the latest one. It has the source code of everything in the image as one archive, split below GitHub's limit of 2 GiB
for a file, with checksums. That is all Debian packages, also those whose license does not ask for it: that is simpler than
judging 182 `copyright` files, and leaves no gaps.

**The digest is that of a list.** The build of the image writes every source package with its exact version from the database of
`dpkg` to `/licenses/sources.txt`, also for rebuilds (`0.19.0-3+b8` comes from `0.19.0-3`) and for what Debian names in
`Built-Using` and `Static-Built-Using`: `tini` contains parts of an older C library than the one in the image. The commits of the
MPL packages follow, from the [table](../licensing.md#get-the-source-code). Dates, addresses in the archive and the version of Trickstarr are not in
it, so the same packages always give the same digest. The build fails if a package has no `copyright` file.

**The digest is pinned** as `SOURCE_SET` in the `Dockerfile`, like every other input, and the build fails if it is wrong. So the image can
name its source code in a label, and the notes of a release can link to it, without anything to look up. Whoever changes
packages sees it in the diff.

**The maintainer uploads a new set by hand,** with one command, before the change is merged. `scripts/source-set.sh publish` gets the
files with `scripts/fetch-sources.sh`, whose signature and checksums apt verifies. It uploads a draft, which nobody sees, and
publishes it only when GitHub has the right digests. A set that is there is never uploaded again.

**CI checks that it is there,** in seconds: every file can be downloaded without an account, the list has the digest, and
the digests of GitHub are those of `SHA256SUMS`. An image without its source code is not published. Nothing in CI uploads
or downloads the archive.

**The written offer stays** as it was, for versions that people already have, and as a second way.

## Alternatives

- **Publish the source with each image,** in GHCR or its release. The safest reading of "the same place", at the price of 1.5 GB
  for each release.
- **Upload a new set in the release workflow.** No manual step, but it would add minutes to that release and another
  thing that can fail between the tests and the image. A workflow of its own for a command every week or two is not
  worth it either; the script can run in one if that changes.
- **Each source package as a file of its own.** GitHub changes names with characters such as `~`, and limits how many files can be
  created in a minute.
- **Only the packages that ask for it.** Chromium, almost half of it, would stay, and each package would need a judgment.
- **Hash the archive instead of the list.** The build would have to download everything to know the digest. The files belong to
  the list, because Debian never reuses a version, and a commit is a digest itself.
- **The offer alone, or only a link to Debian.** Not enough for the LGPL-2.1.
- **An image without software under the GPL.** Chromium itself has parts under the LGPL, so a duty would remain.

## Consequences

- An update of Chromium needs one more command, and somebody who may create releases. Until then its pull request fails.
- The page of releases also shows the source code, once for each set.
- **Releases with source code must stay** as long as the images that refer to them, and three years longer for the offer.
  Nothing cleans them up.
- The offer still obliges the maintainer to answer requests, also if the project ends.
- That releases and registry of GitHub are "the same place" is our reading. [What is not settled](../licensing.md#what-is-not-settled) has this and
  what else remains. No lawyer has reviewed it.
- That Debian names everything that was linked in statically is Debian's responsibility, and we cannot check it.

## What was tried

1. **All of it with each image:** as an artifact in GHCR, as files of the release, and as an artifact of every run of CI. The
   first release spent 45 minutes on the first of these uploads and was cancelled.
2. **A written offer, and directions to Debian's archive** (#63). The version `2026.12.27` was published like that. It left the LGPL-2.1 open.
