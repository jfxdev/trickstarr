#!/usr/bin/env bash
# The source code of what is in the image, as a release of its own on GitHub. The digest of the list in the image names
# it, so all images with the same packages share one, and it is uploaded once. See docs/adr/031-corresponding-source.md.
#
#   source-set.sh check            Fails if not everybody can download the set of this commit. Transfers a few kB
#   source-set.sh publish <image>  Publishes the set of a local image, about 1.5 GB, unless it is there
#
# Both need `gh`, signed in. Publishing also needs Docker, GNU tar and 4 GB in $TMPDIR, and can be repeated.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C

REPOSITORY=jfxdev/trickstarr
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "::error::$1" >&2
  exit 1
}

digest() { sha256sum "$1" | cut -d ' ' -f 1; }

# Whether GitHub has stored exactly what the checksums say. It computes the digests itself.
stored() {
  gh api "repos/$REPOSITORY/releases/$1" \
    --jq '.assets[] | select(.name != "SHA256SUMS") | "\(.digest // "" | ltrimstr("sha256:"))  \(.name)"' |
    sort -k 2 | diff - "$2" >&2
}

check() {
  local id=$1 tag=sources-$1 url name
  url=https://github.com/$REPOSITORY/releases/download/$tag
  mkdir -p "$work/public"
  # Without signing in, as everybody else.
  for name in SHA256SUMS sources.txt; do
    public "$url/$name" "$work/public/$name" ||
      fail "Cannot download $url/$name. Is it published? See docs/supply-chain.md#publish-the-source-code"
  done
  [[ $(digest "$work/public/sources.txt") == "$id" ]] || fail "$tag has the list of another set"
  grep -q '  sources\.tar\.00$' "$work/public/SHA256SUMS" || fail "$tag has no source code"
  stored "tags/$tag" "$work/public/SHA256SUMS" || fail "$tag is incomplete or damaged"
  while read -r _ name; do
    public "$url/$name" /dev/null --range 0-0 || fail "Cannot download $url/$name"
  done < "$work/public/SHA256SUMS"
  echo "The source code is at https://github.com/$REPOSITORY/releases/tag/$tag"
}

public() {
  curl --fail --silent --show-error --location --retry 3 --retry-all-errors --output "$2" "${@:3}" "$1"
}

publish() {
  local image assets=$work/assets id tag draft release
  # A tag can move between reading the list and getting the files, and an ID cannot.
  image=$(docker image inspect --format '{{.Id}}' "$1")
  mkdir "$assets"
  docker run --rm --entrypoint cat "$image" /licenses/sources.txt > "$assets/sources.txt"
  id=$(digest "$assets/sources.txt")
  tag=sources-$id
  draft=$(gh release view "$tag" --repo "$REPOSITORY" --json isDraft --jq .isDraft || echo none)
  if [[ $draft == false ]]; then
    check "$id"
    return
  fi

  scripts/fetch-sources.sh "$image" "$work/sources"
  # The same files give the same archive. A file on GitHub has to be smaller than 2 GiB.
  tar --create --directory "$work" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
    --mode='u=rwX,go=rX' sources | split --bytes=1900M --numeric-suffixes - "$assets/sources.tar."
  (cd "$assets" && sha256sum -- * > "$work/SHA256SUMS")
  mv "$work/SHA256SUMS" "$assets"

  # Nobody sees a draft, so an upload that was interrupted is not taken for a set. The next attempt goes on with it.
  if [[ $draft == none ]]; then
    gh release create "$tag" --repo "$REPOSITORY" --draft --latest=false \
      --title "Source code ${id:0:12}" --notes "$(notes "$tag")"
  fi
  gh release upload "$tag" --repo "$REPOSITORY" --clobber "$assets"/*
  release=$(gh release view "$tag" --repo "$REPOSITORY" --json databaseId --jq .databaseId)
  stored "$release" "$assets/SHA256SUMS" || fail "The upload is damaged. Run this again"
  gh release edit "$tag" --repo "$REPOSITORY" --draft=false --latest=false
  check "$id"
}

notes() {
  cat << END
**This is no version of Trickstarr.** It is the source code of the software in its container image: every Debian package
with patches and build scripts, and the packages under the MPL-2.0. All images whose label
\`io.github.jfxdev.trickstarr.sources\` names this page contain exactly what \`sources.txt\` lists.

\`\`\`sh
gh release download $1 --repo $REPOSITORY    # or with the links below
sha256sum --check SHA256SUMS
cat sources.tar.* | tar --extract
\`\`\`

[What the licenses ask for](https://github.com/$REPOSITORY/blob/main/docs/licensing.md#debian-packages-and-chromium).
Do not delete this release: images that people have refer to it.
END
}

case "${1:-}" in
  check) check "$(sed -n 's/^ARG SOURCE_SET=//p' Dockerfile)" ;;
  publish) publish "${2:?Usage: source-set.sh publish <image>}" ;;
  *) fail 'Usage: source-set.sh check | publish <image>' ;;
esac
