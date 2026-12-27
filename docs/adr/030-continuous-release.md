# ADR 030: continuous releases with calendar versions

Status: accepted (issue #8). Replaces the release by tag of [ADR 012](012-container-distribution.md). **Rewritten on
2026-12-27,** when the machinery of the first version was removed; the [history](#what-was-removed) is below.

## Context

Every push to main has to be released without anybody choosing a number, creating a tag or approving a run. Trickstarr is a
side project of one person. A release has to be quick, and whoever looks at it once a month has to understand it.

## Decision

### Two kinds of versions

|              | Application                                                 | `@trickstarr/sdk`, `@trickstarr/provider-testing`      |
| ------------ | ----------------------------------------------------------- | ------------------------------------------------------ |
| Version      | UTC date: `2026.12.26`, then `2026.12.26.1`, `2026.12.26.2` | SemVer, each its own ([ADR 008](008-compatibility.md)) |
| Chosen by    | The release                                                 | The author of a change, in `package.json`              |
| Released     | Every push to main                                          | When the version is new                                |
| Tells a user | How old it is                                               | Whether a provider still fits                          |

The application has no API that others build against by version, except the SDK, which has its own. npm accepts neither four
numbers nor `2026.01.05`, so calendar versions would not work there. The `package.json` files of server and web UI say `0.0.0` for
good. The build of the image gets the version and puts it into the labels and into `build.json`, from where the server, its
metrics and the web UI have it. Everything else is `0.0.0-dev`. The user agent has no version.

### One workflow

`release.yml` checks pull requests and main with the same jobs. On main two more jobs publish. The image is built once, with
its version. The archive of that build is tested, scanned and uploaded, byte for byte.

The acceptance runs on two machines, with the scan and the browser tests on a third, because a release should take less than ten
minutes. _Acceptance (amd64)_ collects their results for the rules of the branch.

**One run releases at a time,** by the concurrency group of GitHub Actions. While it runs, the newest commit waits. GitHub drops
the runs between the two, and that is wanted: the newest commit contains the others, and the generated notes list them all.

**Tags in Git keep versions apart.** The number is the next free one of the day. GitHub creates a tag only if there is none, so
of two writers one loses, whatever happens to the concurrency group. The steps of a release are few, and each can be repeated:

| Step                                                  | When it is repeated                                             |
| ----------------------------------------------------- | --------------------------------------------------------------- |
| 1. Build, test and scan the image                     | A commit with a tag keeps its version                           |
| 2. Create the tag                                     | Fails if it belongs to another commit                           |
| 3. Upload the image with its version                  | One of the same commit stays; one of another commit is an error |
| 4. Attest it                                          | Attests it once more, which does no harm                        |
| 5. Move `latest`, unless a later commit has a version | An old run never moves it back                                  |
| 6. Create the release on GitHub, with generated notes | Skipped if it is there                                          |

Whoever repeats a failed release does so with the button of GitHub. Nothing repeats it by itself. A later push does not
need it.

### Packages

A job of its own publishes the tarballs that were tested, SDK first, because the toolkit depends on its exact version. It asks npm
for each version and skips what npm has. **Neither npm nor the image waits for the other.** If npm does not know a package yet, it
cannot trust the workflow, and the job only warns.

### No approval, but protection

A protected main, a ruleset for the tags, and the environment `release`, which only main can use, are settings of GitHub. No
program checks them. A required reviewer of that environment would hold back releases, if that is ever wanted.

## Alternatives

- **Release each commit of main on its own.** The first version did, with a queue of its own. It took most of the code, for
  versions that nobody can tell apart.
- **Reserve the version before the tests.** Failed tests would use up numbers, and `2026.12.26` might not exist.
- **Add the version to the tested image afterwards.** That is another image, with a configuration nobody has tested.
- **Publish the image of the pull request.** It has no version, and main can have moved on.
- **A finished action for releases,** such as semantic-release or release-please. They are made for SemVer and commit messages.
- **Two workflows, one of which calls the other.** What a called workflow finds wrong with the image would hold up the packages.

## Consequences

- A commit that is pushed while a release runs, and followed by another before it ends, gets no version of its own.
- A failed release stays unfinished until somebody repeats it, or the next push is released. GitHub reports it by e-mail, unless
  that is turned off.
- If a release fails between steps 2 and 3, its number has a tag and no image. The next commit gets the next number.
- Whoever can write to the repository can create tags. The ruleset keeps them from changing or deleting any.
- Published packages are not installed from npm again as a test. The tarballs were, before.

## What was removed

The first version had six workflows and 2,840 lines of TypeScript with 2,701 lines of tests. It built each image twice, kept a
queue of all commits with counted attempts, repaired earlier releases every hour, checked the settings of the repository, and
published the source code of every package with each image. Its first release was cancelled after 57 minutes, 45 of them in the
upload of source code ([run](https://github.com/jfxdev/trickstarr/actions/runs/52130213003)), and nothing had been published.
[Supply chain](../supply-chain.md#before-and-after) compares the two.
