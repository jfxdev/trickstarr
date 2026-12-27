#!/usr/bin/env bash
# Gets the exact source code of the Debian packages in an image, from the dated archive that they came from. apt of the
# image does it, so the signature of Debian and all checksums are verified. See docs/licensing.md.
# Usage: scripts/fetch-sources.sh <image> [directory]
# With a directory, downloads about 1.5 GB into it. Without, only checks that everything is there.
set -euo pipefail

image=${1:?Usage: fetch-sources.sh <image> [directory]}
options=()
if [[ $# -gt 1 ]]; then
  mkdir -p "$2"
  options=(--volume "$(realpath "$2"):/sources")
fi

docker run --rm --interactive --user 0 --security-opt no-new-privileges "${options[@]}" \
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
mapfile -t packages < /licenses/debian-sources.txt
if [[ -d /sources ]]; then
  cd /sources
  apt-get source -qq --download-only "${packages[@]}"
  chown -R "$(stat --format %u:%g .)" .
else
  # Fails if the signed index does not have one of them in exactly this version.
  apt-get source -qq --print-uris "${packages[@]}" | grep -c "^'" | sed 's/$/ files/'
fi
echo "Found the source code of ${#packages[@]} packages"
IN_THE_IMAGE
