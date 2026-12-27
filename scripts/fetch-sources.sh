#!/usr/bin/env bash
# Gets the exact source code behind an image, about 1.5 GB: the Debian packages from the dated archive that they came
# from, and the MPL packages from GitHub. apt of the image does the first, so the signature of Debian and all checksums
# are verified. See docs/licensing.md. Usage: scripts/fetch-sources.sh <image> <directory>
set -euo pipefail

image=${1:?Usage: fetch-sources.sh <image> <directory>}
directory=${2:?Usage: fetch-sources.sh <image> <directory>}
mkdir -p "$directory"
directory=$(realpath "$directory")

# A tag can move while this runs, and an ID cannot.
docker image inspect "$image" > /dev/null 2>&1 || docker pull --quiet "$image"
image=$(docker image inspect --format '{{.Id}}' "$image")
list=$(docker run --rm --entrypoint cat "$image" /licenses/sources.txt)

# https://github.com/<owner>/<name>/archive/<commit>.tar.gz
while read -r url; do
  name=${url#https://github.com/}
  name=${name/\/archive\//-}
  curl --fail --silent --show-error --location --retry 5 --output "$directory/${name/\//-}" "$url"
done < <(grep '^https://' <<< "$list")

docker run --rm --interactive --user 0 --security-opt no-new-privileges --volume "$directory:/sources" \
  --entrypoint /bin/bash "$image" -s << 'IN_THE_IMAGE'
set -euo pipefail
# The image has no certificates but those of Node.js.
node -e "process.stdout.write(require('tls').getCACertificates().join('\n'))" > /tmp/ca.crt
cat > /etc/apt/apt.conf.d/99sources << 'END'
Acquire::https::CaInfo "/tmp/ca.crt";
Acquire::Retries "5";
APT::Update::Error-Mode "any";
APT::Sandbox::User "root";
END
sed -i 's/^Types: deb$/Types: deb-src/' /etc/apt/sources.list.d/debian.sources
apt-get update -qq
mapfile -t packages < <(grep -v '^https://' /licenses/sources.txt)
cd /sources
# Fails if the signed index does not have one of them in exactly this version.
apt-get source -qq --download-only "${packages[@]}"
chown -R "$(stat --format %u:%g .)" .
echo "Got the source code of ${#packages[@]} Debian packages"
IN_THE_IMAGE
