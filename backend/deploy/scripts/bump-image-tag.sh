#!/usr/bin/env bash
# Set image.{python,toolgate,ingress,web}.tag in a values file (lines marked "# x-release: ...").
# Usage: bump-image-tag.sh <values-file> <tag>
set -euo pipefail
file="$1"; tag="$2"
[[ "$tag" =~ ^(sha-[0-9a-f]{7,40}|[0-9]+\.[0-9]+\.[0-9]+)$ ]] || { echo "bad tag: $tag" >&2; exit 1; }
for kind in python toolgate ingress web; do
  grep -q "# x-release: ${kind}-tag" "$file" || { echo "marker for $kind missing in $file" >&2; exit 1; }
  sed -i -E "s|^(\s*tag: )\"[^\"]*\"(\s*# x-release: ${kind}-tag)|\1\"${tag}\"\2|" "$file"
done
grep -n "x-release" "$file"
