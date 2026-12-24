#!/usr/bin/env sh
# wire-gate.sh builds two production apps, serves them, and checks every
# budgeted route against perf/budgets/wire.json with cmd wiregate:
#
#   scaffold  a fresh `gosx init` app plus one counter-island page
#             (perf/wire/testdata/counter)
#   docs      examples/gosx-docs
#
# The measurement needs no browser: it fetches each page and every resource
# on its load path with `Accept-Encoding: br, gzip`, so bytes, request counts,
# compression, cache and cookie headers are deterministic for a given build.
#
# Environment:
#   WIRE_GATE_MODE=check|update  update rewrites the budget to the
#                                measurements (limits only move down).
#   WIRE_GATE_BASE_BUDGET=FILE   base-branch budget for the ratchet check, or
#                                "none" when the base tree has no budget file.
#   WIRE_GATE_ALLOW_RAISE=1      with update, also raise limits; the ratchet
#                                then needs a route-level raiseReason or
#                                a reason in each raise map.
#   WIRE_GATE_REUSE_DOCS=1       reuse an existing examples/gosx-docs/dist.
#   WIRE_GATE_OUT=DIR            report directory (default build/wire-gate).
#   GOSX_TOOL_CACHE=DIR          keep what TinyGo and wasm-opt wrote in DIR for
#                                a later step (internal/toolcache).
#
# To estimate the size cost of a change to the WASM runtime before a hosted run,
# without this gate: a docs route that loads the full runtime counts the Brotli
# size of that runtime after Binaryen version_108 as its wasmWireBytes
# (frameworkJsWireBytes and totalWireBytes contain it). With wasm-opt
# version_108 on PATH, run
#   GOWORK=off GOTOOLCHAIN=go1.26.10 go run ./cmd/gosx build-runtime OUTDIR
# before and after the change and compare the sizes of
# OUTDIR/gosx-runtime.wasm.br (the full runtime) and
# OUTDIR/gosx-runtime-core.wasm.br (the core runtime). The command builds every
# runtime variant, so it takes several minutes.
#
# Name the Go release that the hosted job's "Set up Go" step installed (1.26.10
# in run 40748289292): the Go patch release changes the size. For PR 772 the
# full runtime came out at 669,226 B at e248a8bd77 and 669,634 B at 369233ad51
# with Go 1.26.10, the two sizes that hosted runs 40709787018 and 40748289292
# measured. With Go 1.26.0, which go picked from go.mod on the machine that
# priced the PR, it was 669,510 B at 369233ad51, and the growth since e248a8bd77
# looked like 293 B against the hosted 408 B, so the caps built from it failed.
# The Go 1.25.5 SDK in GOSX_TINYGO_GOROOT is only the fallback for a Go that
# TinyGo rejects; built with it the runtime was 668,476 B.
set -eu

mode="${WIRE_GATE_MODE:-check}"
out="${WIRE_GATE_OUT:-build/wire-gate}"
scaffold_port="${WIRE_GATE_SCAFFOLD_PORT:-8742}"
docs_port="${WIRE_GATE_DOCS_PORT:-8743}"
go_cmd="${GO:-go}"
root="$(pwd)"

mkdir -p "$out"
out="$(CDPATH= cd -- "$out" && pwd)"
gosx_bin="$out/gosx"
wiregate_bin="$out/wiregate"
# The scaffold lives outside the repository so repository-wide checks (gofmt,
# go list) never see it.
scaffold_dir="$(mktemp -d "${TMPDIR:-/tmp}/gosx-wire-gate.XXXXXX")/scaffold"
pids=""
cleanup() {
	for pid in $pids; do
		kill "$pid" 2>/dev/null || true
		wait "$pid" 2>/dev/null || true
	done
	rm -rf "$(dirname "$scaffold_dir")"
}
trap cleanup EXIT INT TERM

GOWORK=off "$go_cmd" build -o "$gosx_bin" ./cmd/gosx
GOWORK=off "$go_cmd" build -o "$wiregate_bin" ./perf/wire/cmd/wiregate
# Both apps ship the same runtime: compile it for the first, reuse the bytes for
# the second.
tools_bin="$(GOWORK=off "$go_cmd" run ./internal/toolcache install "${GOSX_TOOL_CACHE:-$(dirname "$scaffold_dir")/tools}")"
export PATH="$tools_bin:$PATH"

"$gosx_bin" init "$scaffold_dir" --module example.com/wiregate >/dev/null
# This gate measures the checked-out compiler and runtime together. A freshly
# scaffolded app otherwise pins the last release, whose ABI can be older than
# the source currently under test.
(cd "$scaffold_dir" && GOWORK=off "$go_cmd" mod edit -replace "m31labs.dev/gosx=$root")
mkdir -p "$scaffold_dir/app/counter"
cp perf/wire/testdata/counter/page.gsx perf/wire/testdata/counter/page.server.go "$scaffold_dir/app/counter/"
# Measure the same static starter/counter snapshots as the wire baseline.
# The scaffold's public sample loaders otherwise stay dynamic by default.
printf '%s\n' '{"prerender":true}' >"$scaffold_dir/app/route.config.json"
(cd "$scaffold_dir" && GOWORK=off nice -n 10 "$gosx_bin" build --prod . >"$out/scaffold-build.log" 2>&1) || {
	echo "wire-gate: scaffold production build failed" >&2
	tail -n 50 "$out/scaffold-build.log" >&2
	exit 1
}

if [ "${WIRE_GATE_REUSE_DOCS:-}" != "1" ] || [ ! -x examples/gosx-docs/dist/run.sh ]; then
	GOWORK=off nice -n 10 "$gosx_bin" build --prod ./examples/gosx-docs >"$out/docs-build.log" 2>&1 || {
		echo "wire-gate: docs production build failed" >&2
		tail -n 50 "$out/docs-build.log" >&2
		exit 1
	}
fi


start() {
	name="$1"
	dir="$2"
	port="$3"
	ready="$4"
	local_secret="$(openssl rand -hex 32)"
	PORT="127.0.0.1:$port" \
	GOSX_LISTEN_ADDR="127.0.0.1:$port" \
	PUBLIC_URL="http://127.0.0.1:${port}" \
	SESSION_SECRET="$local_secret" \
		"$dir/dist/run.sh" >"$out/${name}-server.log" 2>&1 &
	pid=$!
	pids="$pids $pid"
	deadline=$(( $(date +%s) + 60 ))
	until curl -fsS "http://127.0.0.1:${port}${ready}" >/dev/null 2>&1; do
		if ! kill -0 "$pid" 2>/dev/null; then
			echo "wire-gate: $name server exited before readiness" >&2
			cat "$out/${name}-server.log" >&2 || true
			exit 1
		fi
		if [ "$(date +%s)" -ge "$deadline" ]; then
			echo "wire-gate: timed out waiting for $name" >&2
			cat "$out/${name}-server.log" >&2 || true
			exit 1
		fi
		sleep 0.25
	done
}

start scaffold "$scaffold_dir" "$scaffold_port" /api/health
start docs "$root/examples/gosx-docs" "$docs_port" /readyz

write_flag=""
if [ "$mode" = "update" ]; then
	write_flag="-write"
	if [ "${WIRE_GATE_ALLOW_RAISE:-}" = "1" ]; then
		write_flag="-write -allow-raise"
	fi
fi

status=0
"$wiregate_bin" check \
	-budget perf/budgets/wire.json \
	-app "scaffold=http://127.0.0.1:${scaffold_port}" \
	-app "docs=http://127.0.0.1:${docs_port}" \
	-report "$out/wire-report.json" \
	-markdown "$out/wire-report.md" \
	$write_flag || status=$?

case "${WIRE_GATE_BASE_BUDGET:-}" in
"") ;;
none) "$wiregate_bin" ratchet -initial -head perf/budgets/wire.json || status=1 ;;
*) "$wiregate_bin" ratchet -base "$WIRE_GATE_BASE_BUDGET" -head perf/budgets/wire.json || status=1 ;;
esac

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
	{
		echo "## Wire gate"
		echo
		cat "$out/wire-report.md"
	} >>"$GITHUB_STEP_SUMMARY"
fi
exit "$status"
