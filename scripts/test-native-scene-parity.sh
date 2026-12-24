#!/usr/bin/env bash
# Opens the typed Scene3D fixtures in a native window on this system's own
# graphics API, renders them in Chrome with WebGPU, and compares the pictures.
#
#   scripts/test-native-scene-parity.sh [output-directory]
#
# NATIVE_ARGS and BROWSER_ARGS add profile arguments. On a machine with no GPU
# use NATIVE_ARGS=-allow-cpu BROWSER_ARGS=-software. Linux needs an X11 display
# and a Vulkan driver. For Windows with WebView2, see
# test-desktop-scene-parity.ps1.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$(mktemp -d "${TMPDIR:-/tmp}/gosx-native-parity.XXXXXX")}
mkdir -p "$out/bin" "$out/runtime/build" "$out/captures"
out=$(cd "$out" && pwd)
export GOWORK=off CGO_ENABLED=0

exe=""
if [ "$(go env GOOS)" = windows ]; then exe=.exe; fi
(
  cd "$root/examples/native-webgpu"
  go build -o "$out/bin/scene-native$exe" .
  go build -tags scene_chrome -o "$out/bin/scene-chrome$exe" .
  go build -o "$out/bin/scene-compare$exe" ./cmd/compare
)
(
  cd "$root"
  go run -tags 'grammar_subset grammar_subset_typescript' ./cmd/buildbootstrap -check -emit "$out/runtime/build"
)

status=0
echo "== window: present, resize, minimize, restore"
# shellcheck disable=SC2086 # the argument lists are split on purpose
"$out/bin/scene-native$exe" -fixture textured -smoke ${NATIVE_ARGS:-} || status=1

compare() {
  "$out/bin/scene-compare$exe" -native "$out/bin/scene-native$exe" -browser "$out/bin/scene-chrome$exe" \
    -native-args "${NATIVE_ARGS:-}" -browser-args "${BROWSER_ARGS:-}" \
    -root "$out/runtime" -out "$out/captures" -repeat 2 -tolerance 2 "$@" || status=1
}
# On Linux the basic scene measures 148 pixels and a mean of 0.33: the two
# renderers blend object edges (FXAA) and dither the background a little
# differently.
echo "== basic scene"
compare -fixture basic -max-changed 200 -max-mean 0.40
# Direct3D 12 measures a mean of 1.118 on GitHub's Windows runner. GoGPU's
# Direct3D 12 backend (up to v0.35.15) does not turn on the anisotropic texture
# filter that Chrome uses. Return Windows to 1.10 when GoGPU supports it.
textured_mean=1.10
if [ "$(go env GOOS)" = windows ]; then textured_mean=1.15; fi
echo "== textured scene"
compare -fixture textured -max-changed 14500 -max-mean "$textured_mean" \
  -shadow-control -min-shadow-changed 6000 -max-shadow-disagreement 500
exit "$status"
