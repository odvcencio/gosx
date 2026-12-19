#!/usr/bin/env bash
# Writes client/runtime/scene3d/ocean-fft-kernels.ts from an Elio checkout.
#
# usage: scripts/generate-elio-ocean.sh <elio-dir> [--stdout]
#
# The file adds the TypeScript parameter type to the output of
# `elio emit ts --set ocean --global
# __gosx_scene3d_elio_ocean`: one classic script that assigns a frozen object
# holding every ocean kernel's WGSL, GLSL, bindings and uniform layouts. Do not
# edit it by hand. The drift test (client/js/scene3d-elio-ocean-kernels.test.mts)
# checks the embedded SHA-256 against the sources in the file; set ELIO_DIR to
# also have it regenerate and compare byte for byte.
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [ ! -d "$1" ] || { [ "$#" -eq 2 ] && [ "$2" != --stdout ]; }; then
  echo "usage: $0 <elio-dir> [--stdout]" >&2
  exit 2
fi
elio_dir=$(cd "$1" && pwd)
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out="$root/client/runtime/scene3d/ocean-fft-kernels.ts"
# The upstream emitter targets both JS and TS and leaves deepFreeze untyped.
# Preserve its shader strings and graph hash byte for byte.
emit_ocean() {
  (cd "$elio_dir" && GOWORK=off go run ./cmd/elio emit ts --set ocean --global __gosx_scene3d_elio_ocean) |
    sed 's/^  function deepFreeze(o) {$/  function deepFreeze(o: any) {/'
}
if [ "${2:-}" = --stdout ]; then
  emit_ocean
  exit
fi
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

emit_ocean >"$tmp"
chmod 0644 "$tmp"
mv "$tmp" "$out"
trap - EXIT
echo "wrote $out"
