#!/usr/bin/env bash
# The steps of a release, for .github/workflows/release.yml. Every step can be repeated after a failure, and none
# changes a version that exists. See docs/supply-chain.md#release.
#
#   release.sh version              Prints the version for $GITHUB_SHA
#   release.sh image <archive.tar>  Reserves $VERSION, uploads the archive, and prints the digest of the image
#   release.sh finish               Moves `latest` to $DIGEST and creates the release on GitHub
#   release.sh npm <directory>      Publishes the packed packages whose version npm does not have
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE=ghcr.io/jfxdev/trickstarr
NPM=https://registry.npmjs.org

fail() {
  echo "::error::$1" >&2
  exit 1
}

# Only the tags that are versions of the application.
calver() { grep -E '^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[1-9][0-9]*)?$' || true; }

version() {
  local own day last
  # A commit keeps its version when its release is tried again.
  own=$(git tag --points-at "$GITHUB_SHA" | calver | sort -V | sed -n 1p)
  day=$(date -u +%Y.%m.%d)
  last=$(git tag --list "$day*" | calver | sort -V | sed -n '$p')
  if [[ -n $own ]]; then
    echo "$own"
  elif [[ -z $last ]]; then
    echo "$day"
  elif [[ $last == "$day" ]]; then
    echo "$day.1"
  else
    echo "$day.$((${last##*.} + 1))"
  fi
}

image() {
  local archive=$1 owner revision answer
  answer=$(mktemp)
  # Git creates a tag only if there is none. So a version belongs to one commit, whoever else tries to take it.
  gh api "repos/$GITHUB_REPOSITORY/git/refs" --silent \
    -f "ref=refs/tags/$VERSION" -f "sha=$GITHUB_SHA" >&2 || echo "No new tag. Whose is it?" >&2
  owner=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$VERSION" --jq .object.sha)
  [[ $owner == "$GITHUB_SHA" ]] ||
    fail "$VERSION belongs to $owner. Run all jobs again to get another version"

  if revision=$(skopeo inspect --no-tags "docker://$IMAGE:$VERSION" \
    --format '{{ index .Labels "org.opencontainers.image.revision" }}' 2> "$answer"); then
    # From an earlier attempt, which had passed the same tests. It is not replaced.
    [[ $revision == "$GITHUB_SHA" ]] || fail "$IMAGE:$VERSION is an image of $revision"
  elif grep -qiE 'manifest unknown|name unknown|not found' "$answer"; then
    skopeo copy --quiet --all --preserve-digests "oci-archive:$archive" "docker://$IMAGE:$VERSION" >&2
  else
    # Not being allowed to look is not the same as nothing being there.
    fail "Cannot look for $IMAGE:$VERSION: $(cat "$answer")"
  fi
  skopeo inspect --raw "docker://$IMAGE:$VERSION" | sha256sum | sed 's/^\([0-9a-f]*\).*/sha256:\1/'
}

finish() {
  local newer latest=true notes sources previous start=()
  # An old run that is repeated must not move `latest` back.
  newer=$(git tag --contains "$GITHUB_SHA" | calver | grep -vxF "$VERSION" || true)
  if [[ -n $newer ]]; then latest=false; fi
  if [[ $latest == true ]]; then
    skopeo copy --quiet --all --preserve-digests "docker://$IMAGE@$DIGEST" "docker://$IMAGE:latest"
  fi
  if gh release view "$VERSION" > /dev/null 2>&1; then return; fi
  sources=$(sed -n 's/^ARG SOURCE_SET=//p' Dockerfile)
  notes="\`$IMAGE:$VERSION@$DIGEST\` (\`linux/amd64\`), with \`@trickstarr/sdk\` $(package_version sdk).

The image contains software under the GPL, the LGPL and the MPL. **[Download its source code](https://github.com/$GITHUB_REPOSITORY/releases/tag/sources-$sources)** ([what this is](https://github.com/$GITHUB_REPOSITORY/blob/$VERSION/docs/licensing.md#get-the-source-code))."
  # Otherwise GitHub might take a release of source code for the previous version.
  previous=$(git tag --merged "$GITHUB_SHA" | calver | grep -vxF "$VERSION" | sort -V | sed -n '$p' || true)
  if [[ -n $previous ]]; then start=(--notes-start-tag "$previous"); fi
  gh release create "$VERSION" --verify-tag --title "$VERSION" --latest="$latest" --generate-notes \
    "${start[@]}" --notes "$notes"
}

package_version() { node -p "require('./packages/$1/package.json').version"; }

# The status is 200 or 404. After any other answer nobody knows whether something is there.
at_npm() {
  local status
  status=$(curl --silent --show-error --retry 3 --output /dev/null --write-out '%{http_code}' "$NPM/$1")
  [[ $status == 200 || $status == 404 ]] || fail "npm answered $status for $1"
  [[ $status == 200 ]]
}

npm_packages() {
  local directory=$1 package name path version tag
  # In this order: the toolkit depends on the exact version of the SDK.
  for package in sdk provider-testing; do
    name=@trickstarr/$package
    path=@trickstarr%2f$package
    version=$(package_version "$package")
    if ! at_npm "$path"; then
      echo "::warning::npm does not know $name yet, so it cannot trust this workflow. See docs/supply-chain.md"
      # Nobody could install the toolkit without its SDK.
      return
    elif at_npm "$path/$version"; then
      echo "npm has $name@$version"
    else
      # npm asks for a tag here. For others it takes `latest`, and refuses if a higher version has that.
      tag=()
      if [[ $version == *-* ]]; then tag=(--tag next); fi
      npm publish "$directory/trickstarr-$package-$version.tgz" --provenance --access public "${tag[@]}"
    fi
  done
}

case "${1:-}" in
  version) version ;;
  image) image "${2:?Usage: release.sh image <archive.tar>}" ;;
  finish) finish ;;
  npm) npm_packages "${2:?Usage: release.sh npm <directory>}" ;;
  *) fail 'Usage: release.sh version | image <archive.tar> | finish | npm <directory>' ;;
esac
