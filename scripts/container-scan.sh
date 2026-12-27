#!/usr/bin/env bash
# Looks for known problems in the Debian and npm packages of an image, and for secrets. scripts/check-browser.mjs looks
# after what nobody has rated yet in Chromium. Usage: scripts/container-scan.sh <image>
set -euo pipefail

TRIVY='aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'

image=${1:?Usage: container-scan.sh <image>}
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
docker save "$image" -o "$archive"
docker run --rm -v "$archive:/image.tar:ro" "$TRIVY" image --input /image.tar \
  --scanners vuln,secret --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 \
  --no-progress --skip-version-check
