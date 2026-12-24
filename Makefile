GO ?= go
GOFMT ?= gofmt
# Go's js/wasm runtime has one thread and aborts when GOMAXPROCS is above 1.
GO_WASM_EXEC ?= env GOMAXPROCS=1 $(shell $(GO) env GOROOT)/lib/wasm/go_js_wasm_exec
NODE ?= node
GZIP ?= gzip
PERL ?= perl
DANMUJI ?= danmuji
CANOPY ?= canopy
CANOPY_CACHE ?= .canopy/index.json
CANOPY_TIMEOUT ?= 120s
CANOPY_GOMAXPROCS ?= 2
CANOPY_GOMEMLIMIT ?= 1536MiB
CANOPY_MAX_VMEM_KB ?= 4194304
TMPDIR ?= /tmp
PERF_URLS ?= http://localhost:8080/
PERF_BUDGET ?= perf/budgets/default.json
PERF_OUT ?= build/perf-report.json
PERF_FLAGS ?= --mobile pixel7 --throttle 4 --coverage
WATER_EVIDENCE_URL ?= http://127.0.0.1:3000/demos/water
WATER_EVIDENCE_OUT ?= build/water-profile-evidence
WATER_EVIDENCE_BUDGET ?= perf/budgets/water-profile-evidence.json
WATER_EVIDENCE_FLAGS ?=
# Run each fuzz smoke target a fixed number of times. This keeps
# continuous-integration runs deterministic and avoids shutdown races.
FUZZTIME ?= 2000x
FUZZ_TIMEOUT ?= 45s
FUZZ_PARALLEL ?= 2
# Prune retained checkouts and generated output before descending into them.
# In particular, fmt must never rewrite source in another checkout.
SOURCE_PRUNE := -type d \( -name '.git' -o -name '.canopy' -o -name '.worktrees' -o -name 'dist' -o -name 'build' -o -name 'tmp' -o -name 'node_modules' \) -prune
# Let find batch path arguments. Expanding every path into one shell
# command can exceed the kernel's per-argument limit on large checkouts.
FIND_GO_FILES = find . $(SOURCE_PRUNE) -o -type f -name '*.go'
DMJFILES := $(shell find . $(SOURCE_PRUNE) -o -type f -name '*.dmj' -print)
DMJGOFILES := $(patsubst %.dmj,%_danmuji_test.go,$(DMJFILES))

.PHONY: fmt fmt-check verify-fmt verify-danmuji canopy-index canopy-stats canopy-clean build-bootstrap test test-unit test-cli test-race-cli test-ci-partitions test-race test-race-pr test-fuzz-smoke test-js test-js-node test-runtime-types test-editor test-wasm test-wasm-islands wasm-size-budget wasm-heap-gate test-e2e test-perf-browser test-ouroboros-smoke test-water-prod test-water-profile-evidence water-profile-evidence test-desktop test-desktop-windows-smoke test-desktop-windows-shipping-smoke test-desktop-windows-update-smoke test-desktop-macos test-docs-deploy test-release-workflow test-release-ancestry test-repo-hygiene test-perf-budget-ci perf-budget perf-budget-ci wire-gate wire-gate-update build-cli build-desktop-windows build-desktop-macos build-runtime ci test-motion-parity test-physics-parity test-vm-parity test-det-parity test-det-parity-arm64-remote build-det-parity-darwin-arm64 lint-deterministic test-nested-modules release-gate

fmt:
	$(FIND_GO_FILES) -exec $(GOFMT) -w {} +
	$(GO) run ./cmd/gosx fmt .

fmt-check:
	@unformatted="$$( $(FIND_GO_FILES) -exec $(GOFMT) -l {} + )" || exit 1; \
	if [ -n "$$unformatted" ]; then \
		echo "unformatted files:"; \
		echo "$$unformatted"; \
		exit 1; \
	fi
	@$(GO) run ./cmd/gosx fmt --check .

verify-fmt: fmt-check

verify-danmuji:
	@command -v $(DANMUJI) >/dev/null 2>&1 || { echo "danmuji not found; install with: go install github.com/odvcencio/danmuji/cmd/danmuji@v0.3.2"; exit 1; }
	@before="$$(mktemp)"; after="$$(mktemp)"; \
	trap 'rm -f "$$before" "$$after"' EXIT; \
	for f in $(DMJGOFILES); do \
		if [ -f "$$f" ]; then sha256sum "$$f"; else echo "MISSING  $$f"; fi; \
	done | sort > "$$before"; \
	echo "$(DANMUJI) build ."; \
	$(DANMUJI) build . || exit $$?; \
	echo "$(PERL) -0pi -e 's{//line \\Q$(CURDIR)/\\E}{//line }g' $(DMJGOFILES)"; \
	$(PERL) -0pi -e 's{//line \Q$(CURDIR)/\E}{//line }g' $(DMJGOFILES); \
	echo "$(GOFMT) -w $(DMJGOFILES)"; \
	$(GOFMT) -w $(DMJGOFILES); \
	for f in $(DMJGOFILES); do \
		if [ -f "$$f" ]; then sha256sum "$$f"; else echo "MISSING  $$f"; fi; \
	done | sort > "$$after"; \
	if ! diff -u "$$before" "$$after"; then \
		echo "danmuji generated files are stale; rebuild with: make verify-danmuji"; \
		exit 1; \
	fi; \
	if [ "$$CI" = "true" ]; then \
		untracked="$$(git status --porcelain -- $(DMJGOFILES) | awk '/^\?\?/ {print}')"; \
		if [ -n "$$untracked" ]; then \
			echo "danmuji generated files are missing from git:"; \
			echo "$$untracked"; \
			exit 1; \
		fi; \
	fi

canopy-index:
	mkdir -p $(dir $(CANOPY_CACHE))
	CANOPY=$(CANOPY) CANOPY_TIMEOUT=$(CANOPY_TIMEOUT) CANOPY_MAX_VMEM_KB=$(CANOPY_MAX_VMEM_KB) \
		CANOPY_GOMAXPROCS=$(CANOPY_GOMAXPROCS) CANOPY_GOMEMLIMIT=$(CANOPY_GOMEMLIMIT) \
		./scripts/canopy-safe.sh index build . --out $(CANOPY_CACHE)

canopy-stats:
	@if [ ! -f "$(CANOPY_CACHE)" ]; then \
		echo "$(CANOPY_CACHE) is missing; run: make canopy-index"; \
		exit 1; \
	fi
	CANOPY=$(CANOPY) CANOPY_TIMEOUT=$(CANOPY_TIMEOUT) CANOPY_MAX_VMEM_KB=$(CANOPY_MAX_VMEM_KB) \
		CANOPY_GOMAXPROCS=$(CANOPY_GOMAXPROCS) CANOPY_GOMEMLIMIT=$(CANOPY_GOMEMLIMIT) \
		./scripts/canopy-safe.sh index stats --cache $(CANOPY_CACHE)

canopy-clean:
	rm -rf .canopy

test:
	$(GO) test ./...

# The production-build integration tests in cmd/gosx require TinyGo and account
# for nearly all of `go test ./...` wall time. CI runs this exhaustive
# non-CLI partition beside test-cli. internal/citest discovers the packages,
# proves the two partitions are disjoint and complete, and prints the exact
# package counts before it delegates to `go test`. UNIT_SHARD=0|1|2 runs one
# third of the unit partition; unset, all unit packages run.
test-unit:
ifdef UNIT_SHARD
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest unit $(UNIT_SHARD)
else
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest test unit
endif

.PHONY: test-budget-contract test-budget-derive
test-budget-contract:
	GOWORK=off $(GO) test ./perf/budget

.PHONY: test-budget-public
test-budget-public:
	GOWORK=off $(GO) test ./perf/budget -run 'Test(Public|ReportSchema)'

.PHONY: test-budget-measure
test-budget-measure:
	GOWORK=off $(GO) test ./perf/budget -run 'Test(Measure|HTTPMeasure|Inline)'

.PHONY: test-budget-trailers
test-budget-trailers:
	GOWORK=off $(GO) test ./perf/budget -run 'Test(Trailer|Acknowledge)'

.PHONY: test-budget-gate
test-budget-gate:
	GOWORK=off $(GO) test ./perf/budget -run 'Test(Check|Policy|Exception|Approval)'

.PHONY: test-budget-cli
test-budget-cli:
	GOWORK=off $(GO) test ./cmd/gosx -run TestBudget
	GOWORK=off $(GO) test ./perf/budget -run 'Test(Markdown|Collect)'

test-budget-derive:
	GOWORK=off $(GO) test ./perf/budget -run 'Test(Derive|Transfer|Sensitivity)'

# CI runs the three exhaustive name partitions separately. An ordinary test-cli
# invocation still runs the full package with the same 25-minute timeout.
test-cli:
ifdef CLI_SHARD
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest cli $(CLI_SHARD)
else
	$(GO) test -timeout 25m ./cmd/gosx
endif

# One name shard of the CLI tests under the race detector. test-race leaves
# cmd/gosx out because it needs its own shards to finish inside the 60-minute
# package alarm.
test-race-cli:
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest cli-race $(CLI_SHARD)

# Proves the tests read built runtime output: copies the tree to $TMPDIR, fails
# if any client/js bundle listed in client/runtime/bundle.lock.json or any
# client/js/bootstrap*.js file is present, and runs the packages that read
# runtime output.
# Whole cmd/gosx runs here, so allow about 25 minutes. BUNDLE_PART=cli runs only
# cmd/gosx and BUNDLE_PART=other runs the rest.
RUNTIME_OUTPUT_PACKAGES ?= ./runtimetest/... ./server/... ./island/... ./cmd/gosx ./dev/... ./perf/wire/... ./perf/ouroboros/... ./engine/wasm/internal/browserworker/...
ifeq ($(BUNDLE_PART),cli)
test-without-bundles: RUNTIME_OUTPUT_PACKAGES := $(filter ./cmd/gosx,$(RUNTIME_OUTPUT_PACKAGES))
else ifeq ($(BUNDLE_PART),other)
test-without-bundles: RUNTIME_OUTPUT_PACKAGES := $(filter-out ./cmd/gosx,$(RUNTIME_OUTPUT_PACKAGES))
else ifneq ($(BUNDLE_PART),)
$(error BUNDLE_PART must be cli or other, not $(BUNDLE_PART))
endif
.PHONY: test-without-bundles
test-without-bundles:
	GOWORK=off $(GO) run scripts/test-without-bundles.go $(RUNTIME_OUTPUT_PACKAGES)

.PHONY: test-island-aot
test-island-aot:
	GOWORK=off $(GO) test -count=1 ./island/aot
	GOWORK=off $(GO) test -count=1 ./ir -run '^TestIslandAOT(StubSignatures|TinyGoDependencyBoundary|GoWASMDependencyBoundary)$$'

.PHONY: test-wasmgen
test-wasmgen:
	GOWORK=off $(GO) test -count=1 ./internal/wasmgen

test-ci-partitions:
	$(GO) test ./internal/citest
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest verify

# RACE_SHARD=0|1|2|3 runs one CI share; unset, the whole suite runs.
test-race:
ifdef RACE_SHARD
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest race $(RACE_SHARD)
else
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest test full-race
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest test ouroboros-race
endif

# Pull requests exercise the reviewed shared-state surfaces without rerunning
# CPU-heavy codec and vector kernels under the race detector. This is a subset
# of test-race: it excludes cmd/gosx, whose production-build tests require
# TinyGo and run without race instrumentation in test-cli on both events.
# Protected-branch pushes race-build every package and run every test except
# nine explicitly validated real-repository evidence recomputations in
# perf/ouroboros. The unit lane runs those deterministic tests; the scoped
# race lane retains a direct
# concurrent network-capture mutation/snapshot test.
test-race-pr:
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest test race

# Native telemetry checks stay non-short so cap and ownership tests execute.
.PHONY: test-telemetry test-telemetry-metric-race test-telemetry-helpers-race
test-telemetry:
	GOWORK=off $(GO) test -count=1 -timeout 5m ./telemetry/... ./server ./route ./scheduled ./hub ./sim ./game/loop

test-telemetry-metric-race:
	GOWORK=off $(GO) test -race ./telemetry/metric

test-telemetry-helpers-race:
	GOWORK=off $(GO) test -race ./internal/clock ./telemetry/telemetrytest

.PHONY: test-telemetry-wasm bench-telemetry
test-telemetry-wasm:
	GOWORK=off GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./telemetry ./telemetry/metric ./telemetry/schema ./internal/clock ./telemetry/telemetrytest ./sim ./game/loop

bench-telemetry:
	GOWORK=off $(GO) test -run '^$$' -bench . -benchmem -count=5 ./telemetry/... ./hub ./sim

.PHONY: test-netplay test-netplay-wasm bench-netplay test-netplay-webrtc test-netplay-browser
# netplay/webrtc is its OWN module (pion stays out of the core go.mod); the
# test-netplay target covers ./netplay/... of the core module only.
test-netplay-webrtc:
	cd netplay/webrtc && GOWORK=off $(GO) vet ./... && GOWORK=off $(GO) test -p 4 -count=1 -race ./...

# test-netplay-browser plays real matches against a Go WASM peer in headless
# Chromium (WebRTC and WebSocket fallback). It needs Playwright in the repo's
# node_modules; set NETPLAY_CHROME to a Chromium or chrome-headless-shell binary
# when Playwright's own download does not run.
test-netplay-browser:
	cd netplay/webrtc && NETPLAY_BROWSER=1 GOWORK=off $(GO) test -count=1 -v -run TestRealBrowser .

# test-engine-worker-browser runs Go WASM engines in a real Web Worker in
# headless Chromium (Thread: worker, fallback, frames, timers). It needs
# Playwright in node_modules; set ENGINE_WORKER_CHROME to a Chromium or
# chrome-headless-shell binary when Playwright's own download does not run.
.PHONY: test-engine-worker-browser test-engine-worker-wasm test-engine-worker-hidden
test-engine-worker-browser:
	ENGINE_WORKER_BROWSER=1 GOWORK=off $(GO) test -count=1 -v ./engine/wasm/internal/browserworker

# test-engine-worker-hidden measures worker clocks in a tab that is really
# hidden. It needs a headed Chrome and a display: set ENGINE_WORKER_HEADFUL_CHROME
# to a Chrome binary and DISPLAY. Takes about 40 seconds.
test-engine-worker-hidden:
	ENGINE_WORKER_BROWSER=1 GOWORK=off $(GO) test -count=1 -v -run TestHiddenTabTimers ./engine/wasm/internal/browserworker

test-engine-worker-wasm:
	GOWORK=off GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" -count=1 ./engine/wasm ./game/host ./game/loop ./scene

test-netplay:
	GOWORK=off $(GO) test -p 4 -count=1 ./netplay/...

test-netplay-wasm:
	GOWORK=off GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" -count=1 ./netplay ./netplay/client ./netplay/signal ./netplay/dgram

bench-netplay:
	GOWORK=off $(GO) test -run '^$$' -bench . -benchmem ./netplay

# test-api fails on an exported Go API break since the last release that is not
# written down, so importers are not surprised.
.PHONY: test-api
test-api:
	GOWORK=off $(GO) run ./scripts/apigate

# test-static keeps new staticcheck findings and dead code out. STATIC_BASE is
# the base commit: the baseline may not grow past it. Without origin/main the
# gate says so instead of skipping that check.
STATIC_BASE ?= $(shell git merge-base HEAD origin/main 2>/dev/null || echo origin/main)
.PHONY: test-static test-static-update
test-static:
	GOWORK=off $(GO) test -count=1 ./scripts/staticgate
	GOWORK=off $(GO) run ./scripts/staticgate -base "$(STATIC_BASE)"

test-static-update:
	GOWORK=off $(GO) run ./scripts/staticgate -update -base "$(STATIC_BASE)"

# vet-wasm-tests type-checks every package of every module for js/wasm and
# Windows, test files included: build-wasm-all compiles no test files, and
# staticcheck only builds the packages that have files of their own there.
.PHONY: vet-wasm-tests
vet-wasm-tests:
	@set -eu; modules=$$(GOWORK=off $(GO) run ./scripts/ciscope modules); \
	for m in . $$modules; do \
		for system in js/wasm windows/amd64; do \
			os=$${system%/*}; arch=$${system#*/}; \
			echo "== $$m $$system"; \
			packages=$$(cd "$$m" && GOWORK=off GOOS=$$os GOARCH=$$arch $(GO) list ./...); \
			if [ -z "$$packages" ]; then echo "no packages, skipped"; continue; fi; \
			(cd "$$m" && GOWORK=off GOOS=$$os GOARCH=$$arch $(GO) vet -buildtags ./...); \
		done; \
	done

test-static: vet-wasm-tests

# test-deps keeps untidy modules, unexplained dependencies and new known
# vulnerabilities out.
DEPGATE_BASE ?= origin/main
.PHONY: test-deps
test-deps:
	GOWORK=off $(GO) run ./scripts/depgate -base $(DEPGATE_BASE) $(DEPGATE_FLAGS)

# prove-fix protects against a fix without a test that fails on BASE.
# check-commits-build protects git bisect: every commit must build.
# check-pr-text protects the pull request record; BODY is your text in a file.
# test-pr-gates tests those gates.
BASE ?= origin/main
HEAD ?= HEAD
.PHONY: prove-fix check-commits-build check-pr-text test-pr-gates
prove-fix:
	GOWORK=off $(GO) run ./scripts/provefix -base "$(BASE)"

check-commits-build:
	bash scripts/check-commits-build.sh "$(BASE)" "$(HEAD)"

check-pr-text:
	@[ -n "$(BODY)" ] || { echo "BODY is missing: make check-pr-text BODY=<file with your text>"; exit 2; }
	GOWORK=off $(GO) run ./scripts/prtext -body "$(BODY)"

test-pr-gates:
	GOWORK=off $(GO) test -count=1 ./scripts/provefix ./scripts/prtext
	bash scripts/check-commits-build-test.sh

.PHONY: test-telemetry-fuzz
test-telemetry-fuzz:
	GOWORK=off GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./server -run '^$$' -fuzz FuzzTrustedProxyResolution -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOWORK=off GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./telemetry -run '^$$' -fuzz FuzzDomainFields -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOWORK=off GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./telemetry -run '^$$' -fuzz FuzzActivityTransitions -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)

test-fuzz-smoke: test-telemetry-fuzz
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./session -run '^$$' -fuzz FuzzDanmujiDecodeSessionCookieNeverPanics -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./crdt -run '^$$' -fuzz FuzzDanmujiLoadDocumentNeverPanics -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./physics -run '^$$' -fuzz FuzzDanmujiRaycastHandlesBoundedNumericInputs -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./route -run '^$$' -fuzz FuzzDanmujiRouterHandlesArbitraryEscapedPaths -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./client/vm -run '^$$' -fuzz FuzzVMEvalNeverPanics -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./client/vm -run '^$$' -fuzz FuzzIslandReuseMatchesFullEval -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./client/vm -run '^$$' -fuzz FuzzValueFromJSONFastMatchesReference -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)
	GOMAXPROCS=$(FUZZ_PARALLEL) $(GO) test ./client/vm -run '^$$' -fuzz FuzzAppendJSONMatchesMarshal -fuzztime=$(FUZZTIME) -parallel=$(FUZZ_PARALLEL) -timeout=$(FUZZ_TIMEOUT)

# build-bootstrap regenerates the generated sources and the bundle lock (pure Go,
# no npm, no node_modules; see cmd/buildbootstrap). It compiles every bundle to
# prove it builds and to record its digest, and writes none of them: the CLI
# compiles bundles into its runtime cache.
#
# cmd/buildbootstrap is a thin wrapper around internal/runtimebundle in the
# main module. Its minifiers and shader compilers belong to build tools only;
# consumer server binaries do not import them (see MODULES.md).
BOOTSTRAP_GRAMMAR_TAGS := grammar_subset grammar_subset_typescript

build-bootstrap:
	GOWORK=off $(GO) run -tags '$(BOOTSTRAP_GRAMMAR_TAGS)' ./cmd/buildbootstrap

# test-runtime-types runs the pinned TypeScript compiler over every runtime
# source: strict mode for the generated ABI contract and for Scene3D
# (tsconfig.scene3d.json), and two per-file error ratchets
# (typecheck-ratchets.json): Scene3D under noImplicitAny, and host/, motion/
# and wasm/ under strict mode. A ratchet fails when a file gains errors; its
# baseline only falls.
test-runtime-types:
	cd client/runtime && npm ci
	cd client/runtime && npm run typecheck

# test-js runs four independent checks:
#   1. The unit tests of the bundle builder itself. internal/runtimebundle
#      compiles every shipped client bundle (bootstrap.js, bootstrap-lite.js,
#      bootstrap-runtime.js, every bootstrap-feature-*.js) into the runtime
#      cache, with its .br/.gz/.map siblings. Nothing is committed. Check 2
#      below detects a STALE lock digest; only these tests detect a WRONG
#      bundle. They also pin the chunk-to-symbol map, so a split that
#      re-duplicates a payload fails here by name.
#   2. The bundle freshness check (pure Go): every bundle compiles, none is
#      committed, and client/runtime/bundle.lock.json holds its digest.
#      GOWORK=off builds the command against this main module with or
#      without a local go.work.
#   3. The runtime unit tests (`node --test`), across *.test.js, *.test.mjs,
#      *.test.ts and *.test.mts under client/js, one directory below
#      client/runtime, and scripts. The globs pick up new suites automatically.
#      Shared helpers are excluded because their names have no .test. suffix.
test-js:
	$(MAKE) test-runtime-types
	# These Go tests inspect runtime TypeScript and JSON outside their package;
	# bypass Go's package cache so source-only renderer edits are always seen.
	GOWORK=off $(GO) test -count=1 -tags '$(BOOTSTRAP_GRAMMAR_TAGS)' ./internal/runtimebundle/... ./internal/webgpulimits/... ./cmd/buildbootstrap/...
	GOWORK=off $(GO) run -tags '$(BOOTSTRAP_GRAMMAR_TAGS)' ./cmd/buildbootstrap --check
	$(MAKE) test-js-node

# test-js-node runs only check 3, the Node suite. The shared harness
# (client/js/runtime-test-harness.ts) loads the pinned TypeScript compiler from
# client/runtime's npm dependencies, so run `cd client/runtime && npm ci`
# first (test-js does, through test-runtime-types).
#
# NODE_TEST_GROUP splits the suite by file name, so a test's CI job never
# moves when files are added: `runtime` is the client/js/runtime-NN-*.test.*
# suites (js-tests runs it after the checks above), `scene3d` is the
# scene3d-[a-k]*.test.* renderer contracts, `scene3d-b` is scene3d-[l-s]*,
# `scene3d-c` is every other scene3d-*.test.* file (names from t on, and any
# name outside a-s), and `other` is every remaining file. The last four run in
# separate required CI jobs. The scene3d split is by first letter after
# "scene3d-" because that balanced the three jobs (about 380 s, 430 s and 450 s
# of test time when measured file by file, 23 December 2026). Unset, run all
# tests.
# The file set matches the original shell globs, where `**` matched one level.
JS_NODE_TEST_EXTENSIONS := js mjs ts mts
JS_NODE_TESTS := $(foreach ext,$(JS_NODE_TEST_EXTENSIONS),$(wildcard client/js/*.test.$(ext) client/runtime/*/*.test.$(ext) scripts/*.test.$(ext)))
JS_NODE_RUNTIME_TESTS := $(foreach ext,$(JS_NODE_TEST_EXTENSIONS),$(wildcard client/js/runtime-[0-9]*.test.$(ext)))
JS_NODE_SCENE3D_ALL_TESTS := $(foreach ext,$(JS_NODE_TEST_EXTENSIONS),$(wildcard client/js/scene3d-*.test.$(ext)))
JS_NODE_SCENE3D_TESTS := $(foreach ext,$(JS_NODE_TEST_EXTENSIONS),$(wildcard client/js/scene3d-[a-k]*.test.$(ext)))
JS_NODE_SCENE3D_B_TESTS := $(foreach ext,$(JS_NODE_TEST_EXTENSIONS),$(wildcard client/js/scene3d-[l-s]*.test.$(ext)))
JS_NODE_SCENE3D_C_TESTS := $(filter-out $(JS_NODE_SCENE3D_TESTS) $(JS_NODE_SCENE3D_B_TESTS),$(JS_NODE_SCENE3D_ALL_TESTS))
# These files measure elapsed time. Each keeps its place in its group and shard,
# but runs before the others and alone, so unrelated Node files and their Go
# subprocesses cannot consume its CPU budget. scripts/provefix has the same list.
JS_NODE_TIMING_TESTS := client/js/scene3d-meshopt.test.mts client/js/w1-gpu-wireup.test.mts
JS_NODE_OTHER_TESTS := $(filter-out $(JS_NODE_RUNTIME_TESTS) $(JS_NODE_SCENE3D_ALL_TESTS),$(JS_NODE_TESTS))
NODE_TEST_GROUP ?=
NODE_TEST_SHARD ?=
#
# JS_TEST_NODE_OPTIONS caps the heap of the test runner and of every test file
# process it starts (they inherit NODE_OPTIONS). A runaway test then fails fast
# and writes one heap snapshot to JS_TEST_HEAP_DIR, instead of growing until it
# starves the machine. Test files peak near 260 MB, so 2 GiB leaves wide
# headroom. Options already in NODE_OPTIONS come later and win, so a caller can
# override these.
JS_TEST_HEAP_DIR ?= $(or $(TMPDIR),/tmp)
JS_TEST_NODE_OPTIONS ?= --max-old-space-size=2048 --heapsnapshot-near-heap-limit=1 --diagnostic-dir=$(JS_TEST_HEAP_DIR)
# No bundle is committed. Node tests read the built runtime through
# client/js/built-runtime.ts, which needs the root that
# `go run ./runtimetest/cmd/root` prints. Build it once per Node command here
# (the Go cache makes later runs cheap) so test processes do not each start Go.
JS_BUILT_RUNTIME_ROOT = GOSX_BUILT_RUNTIME_ROOT="$$(GOWORK=off $(GO) run ./runtimetest/cmd/root)"
JS_TEST_NODE = $(JS_BUILT_RUNTIME_ROOT) NODE_OPTIONS="$(JS_TEST_NODE_OPTIONS) $$NODE_OPTIONS" $(NODE)
define run_js_node_files
	@set -eu; \
	files="$$(printf '%s\n' $(1) | LC_ALL=C sort)"; \
	if [ -n "$(NODE_TEST_SHARD)" ]; then \
		spec="$(NODE_TEST_SHARD)"; \
		case "$$spec" in \
			*[!0-9/]*|""|*/*/*|/*|*/) echo "NODE_TEST_SHARD must be <index>/<total> (0-based); got $$spec" >&2; exit 2 ;; \
		esac; \
		idx="$${spec%%/*}"; tot="$${spec#*/}"; \
		if [ "$$tot" -lt 1 ] || [ "$$idx" -ge "$$tot" ]; then \
			echo "NODE_TEST_SHARD index must satisfy 0 <= index < total; got $$spec" >&2; exit 2; \
		fi; \
		files="$$(printf '%s\n' "$$files" | awk -v idx="$$idx" -v tot="$$tot" 'NF && ((NR-1)%tot)==idx')"; \
		if [ -z "$$files" ]; then \
			echo "NODE_TEST_SHARD=$$spec selected 0 test files" >&2; exit 2; \
		fi; \
		echo "test-js-node: group=$(NODE_TEST_GROUP) shard=$$spec files=$$(printf '%s\n' "$$files" | wc -l | tr -d ' ')"; \
	fi; \
	alone=""; together=""; \
	for file in $$files; do \
		case " $(JS_NODE_TIMING_TESTS) " in \
			*" $$file "*) alone="$$alone $$file" ;; \
			*) together="$$together $$file" ;; \
		esac; \
	done; \
	set +u; \
	if [ -n "$$alone" ]; then $(JS_TEST_NODE) --test --test-concurrency=1 $$alone; fi; \
	if [ -n "$$together" ]; then $(JS_TEST_NODE) --test $$together; fi
endef
test-js-node:
ifeq ($(NODE_TEST_GROUP),)
	$(call run_js_node_files,$(JS_NODE_TESTS))
else ifeq ($(NODE_TEST_GROUP),runtime)
	$(call run_js_node_files,$(JS_NODE_RUNTIME_TESTS))
else ifeq ($(NODE_TEST_GROUP),scene3d)
	$(call run_js_node_files,$(JS_NODE_SCENE3D_TESTS))
else ifeq ($(NODE_TEST_GROUP),scene3d-b)
	$(call run_js_node_files,$(JS_NODE_SCENE3D_B_TESTS))
else ifeq ($(NODE_TEST_GROUP),scene3d-c)
	$(call run_js_node_files,$(JS_NODE_SCENE3D_C_TESTS))
else ifeq ($(NODE_TEST_GROUP),other)
	$(call run_js_node_files,$(JS_NODE_OTHER_TESTS))
else
	$(error NODE_TEST_GROUP must be empty, runtime, scene3d, scene3d-b, scene3d-c or other; got $(NODE_TEST_GROUP))
endif

# test-shaders runs every test that checks shader source with naga or
# glslangValidator. Without those tools the tests skip, or pass unchecked, so
# this target requires both. It finds the files by content: a new shader test
# joins by naming its validator, and a Go one needs Naga in its name too.
# The detail shaders have a script of their own.
SHADER_VALIDATORS := \bnaga\b|glslangValidator
SHADER_NODE_TESTS = $(shell git grep -lE '$(SHADER_VALIDATORS)' -- 'client/js/*.test.*' 'client/runtime/*/*.test.*')
# render/gpu/native is a module of its own: go test cannot reach it from here.
# Its tests use the Go naga library, and native-scene-parity.yml runs them.
SHADER_GO_PACKAGES = $(sort $(dir $(shell git grep -lE '$(SHADER_VALIDATORS)' -- '*_test.go' ':(exclude)render/gpu/native')))
.PHONY: test-shaders
test-shaders:
	naga --version
	glslangValidator --version
	GOSX_REQUIRE_NAGA=1 GOSX_REQUIRE_NAGA_HLSL=1 $(JS_TEST_NODE) --test $(SHADER_NODE_TESTS)
	NAGA=naga GLSLANG_VALIDATOR=glslangValidator $(NODE) scripts/validate-scene-detail-shaders.mts
	GOWORK=off $(GO) test -count=1 -v -run Naga $(addprefix ./,$(SHADER_GO_PACKAGES))

# test-temporal-metrics tests the image metrics of the temporal reference tool.
# It needs numpy.
.PHONY: test-temporal-metrics
test-temporal-metrics:
	PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/scene3d-temporal-reference -p 'test_*.py'

# test-editor builds, vets and tests the nested editor module.
#
# editor/ is its own Go module, so nothing at the repository root reaches it:
# `go list ./editor/...` fails, `make test` never compiles it, and the string
# "editor" appeared nowhere in this file. That hid 3404 non-test lines and 68
# tests from every gate.
#
# GOWORK=off is required, for the same reason as build-bootstrap: the repo-local
# go.work lists the root, ../prism and ../selena, so a command run inside
# editor/ fails with "directory prefix . does not contain modules listed in
# go.work". The module reaches gosx through a replace directive to the parent
# directory, so this target tests the editor against the working tree.
#
# fmt-check already covers these files. FIND_GO_FILES walks the whole tree,
# which crosses the module boundary.
test-editor:
	cd editor && GOWORK=off $(GO) build ./...
	cd editor && GOWORK=off $(GO) vet ./...
	cd editor && GOWORK=off $(GO) test ./...

# build-wasm-all: the gate behind the zero-CGo portability claim.
#
# README says every package compiles to WASM. Nothing enforced that, so the
# claim drifted: examples/vecdb-webgpu-smoke referenced a vecdb prepared-query
# API that had been deleted, and js/wasm had not built cleanly for some time.
# The breakage was documented in prose and in an e2e test gated behind the tag
# `webgpusmoke`, which no target, workflow or script ever passed — so the guard
# could never fail and the prose rotted beside it.
#
# `make test` cannot catch this: it builds for the host, where a _js.go suffix
# excludes the offending file. test-wasm below tests selected packages.
# This target builds EVERY package for js/wasm, which is what the claim says.
build-wasm-all:
	GOOS=js GOARCH=wasm $(GO) build ./...

# test-simd needs Go 1.28 or later: older versions ignore the tag, so there it
# would test plain Go.
.PHONY: test-simd
test-simd:
	$(GO) list -tags gosx_simd -f '{{range .GoFiles}}{{println .}}{{end}}' ./render/internal/matmul | grep -qx mul_simd.go
	$(GO) test -tags gosx_simd ./render/internal/matmul ./render/bundle/...
	GOOS=js GOARCH=wasm $(GO) test -tags gosx_simd -exec="$(GO_WASM_EXEC)" ./render/internal/matmul

test-wasm:
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./client/wasm
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -timeout=3m -exec="$(GO_WASM_EXEC)" ./hub/client
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./client/jsutil
	# Every game package, tests included: build-wasm-all compiles no test files,
	# so a server-only helper (sim.New, a hub) in a game test would otherwise
	# break the browser build of game unnoticed.
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./game/...
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./client/browser ./internal/browserdom ./internal/jsreentry ./hub/socket ./engine/wasm ./netplay/client
	# All of scene, about 20 seconds: a list of names here let worker tests break
	# unnoticed. TestBakeShorelineTexelsMatchAcrossEncodings proves that the
	# browser's uncompressed shoreline PNG decodes to the native one's texels.
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./scene

test-wasm-islands:
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -tags='gosx_tiny_runtime gosx_tiny_islands_only' -exec="$(GO_WASM_EXEC)" ./client/wasm

# test-motion-parity: native↔WASM↔JavaScript parity gate for motion values.
# The native-generated golden corpus proves evaluator parity across targets;
# the bootstrap test runs every sample against the browser-side evaluator.
test-motion-parity:
	GOWORK=off $(GO) test ./motion/
	GOWORK=off GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./motion/ -run TestGolden -v
	GOWORK=off GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./motion/
	$(NODE) --test ./client/js/motion-parity.test.mts

# test-physics-parity: native, fused and WASM parity gate for the rigid body engine.
# Replays the golden corpus under GOOS=js GOARCH=wasm and under GOAMD64=v3 (which
# fuses a multiply and an add) and demands bit equality, so a server's
# authoritative step and a client's predicted step cannot drift. The physics
# package is //gosx:deterministic, so the corpus holds on every build, including
# arm64; see `make test-det-parity-arm64-remote`.
test-physics-parity:
	$(GO) test ./physics/...
	@if grep -qw fma /proc/cpuinfo 2>/dev/null && grep -qw avx2 /proc/cpuinfo 2>/dev/null; then \
		echo "physics parity: GOAMD64=v3 (fused multiply-add enabled)"; \
		GOAMD64=v3 $(GO) test ./physics/ || exit 1; \
	else \
		echo "physics parity: SKIP GOAMD64=v3 run, this CPU has no FMA and AVX2"; \
	fi
	GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./physics/ -run 'TestParityCorpus|TestFusedMultiplyAddProbeIsSound' -v
	GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./physics/

# test-vm-parity: native, fused and WASM parity gate for the scene bundle baker.
# The goldens in client/vm (scene3d_bundle_golden_test.go) were captured at the
# default GOAMD64, which does not fuse a multiply and an add. This runs the package
# at that level, under GOAMD64=v3 (which fuses) and under js/wasm (which cannot
# fuse) and demands the same results. arm64 fuses as well; the source check
# TestRotationHelpersRoundEveryProduct covers the rotation helpers on every host.
# GOMAXPROCS=1 keeps the wasm runtime to one thread, as the other wasm targets do.
test-vm-parity:
	$(GO) test ./client/vm
	@if grep -qw fma /proc/cpuinfo 2>/dev/null && grep -qw avx2 /proc/cpuinfo 2>/dev/null; then \
		echo "vm parity: GOAMD64=v3 (fused multiply-add enabled)"; \
		GOAMD64=v3 $(GO) test ./client/vm || exit 1; \
	else \
		echo "vm parity: SKIP GOAMD64=v3 run, this CPU has no FMA and AVX2"; \
	fi
	GOMAXPROCS=1 GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" ./client/vm

# Deterministic-math parity (package det). The same corpus and golden hashes run
# on every platform and must give the same bits:
#   1. native, at the default GOAMD64 (no fused multiply-add);
#   2. native with GOAMD64=v3, where Go fuses x*y+z, when this CPU supports it;
#   3. js/wasm under Node;
#   4. linux/arm64 under qemu-aarch64, when qemu-aarch64 is installed.
# An Apple Silicon Mac cannot be run from here; `make build-det-parity-darwin-arm64`
# writes test binaries to copy there.
DET_PARITY_OUT ?= build/det-parity
DET_PARITY_PKGS = ./det ./det/parity ./vessel

test-det-parity:
	$(GO) test -p 4 $(DET_PARITY_PKGS)
	@if grep -qw fma /proc/cpuinfo 2>/dev/null && grep -qw avx2 /proc/cpuinfo 2>/dev/null; then \
		echo "det parity: GOAMD64=v3 (fused multiply-add enabled)"; \
		GOAMD64=v3 $(GO) test -p 4 $(DET_PARITY_PKGS) || exit 1; \
	else \
		echo "det parity: SKIP GOAMD64=v3 run, this CPU has no FMA and AVX2 (or /proc/cpuinfo is unreadable)"; \
	fi
	GOOS=js GOARCH=wasm $(GO) test -exec="$(GO_WASM_EXEC)" $(DET_PARITY_PKGS)
	@if command -v qemu-aarch64 >/dev/null 2>&1; then \
		echo "det parity: linux/arm64 under qemu-aarch64"; \
		GOOS=linux GOARCH=arm64 $(GO) test -p 4 -exec="qemu-aarch64" $(DET_PARITY_PKGS) || exit 1; \
	else \
		echo "det parity: SKIP linux/arm64, qemu-aarch64 is not installed (install qemu-user to enable it)"; \
	fi

# test-det-parity-arm64-remote runs the parity tests on a real Apple Silicon Mac
# over ssh. Set PARITY_ARM64_HOST to the ssh alias; it skips when unset.
test-det-parity-arm64-remote:
	GO="$(GO)" ./scripts/det-parity-remote.sh

# build-det-parity-darwin-arm64 cross-compiles the det parity test binaries for
# Apple Silicon into $(DET_PARITY_OUT). Copy them to a Mac and run each one:
#   ./det.test -test.v && ./parity.test -test.v
# The golden data is embedded, so the binaries need no other files.
build-det-parity-darwin-arm64:
	mkdir -p $(DET_PARITY_OUT)
	GOOS=darwin GOARCH=arm64 $(GO) test -c -o $(DET_PARITY_OUT)/det.darwin-arm64.test ./det
	GOOS=darwin GOARCH=arm64 $(GO) test -c -o $(DET_PARITY_OUT)/parity.darwin-arm64.test ./det/parity
	@echo "wrote $(DET_PARITY_OUT)/det.darwin-arm64.test and $(DET_PARITY_OUT)/parity.darwin-arm64.test"
	@echo "copy both to an Apple Silicon Mac and run each with -test.v"

# lint-deterministic runs the deterministic-code analyzer over every package that
# opts in with a //gosx:deterministic comment. The list comes from the source
# tree (scripts/ciscope), so a newly marked package is linted with no edit here.
# internal/ciscope tests that this target, the arm64 workflow and ci.yml keep
# using that list. The analyzer type-checks each package, so it takes package
# directories instead of ./... . Override DET_LINT_PKGS to lint a subset.
DET_LINT_PKGS ?= $(shell $(GO) run ./scripts/ciscope det-packages)
lint-deterministic:
	$(GO) run ./cmd/gosx-detlint $(DET_LINT_PKGS)

# test-nested-modules vets and tests every Go module below the root. The list
# comes from the source tree (scripts/ciscope modules), so a new go.mod is
# covered with no edit here. Each module reaches gosx through its own replace
# directive or a released version; GOWORK=off keeps the repo-local go.work out.
# A module with no Go packages (build/ holds only a go.mod) is skipped, because
# `go vet ./...` fails when the pattern matches nothing.
test-nested-modules:
	@set -eu; modules=$$($(GO) run ./scripts/ciscope modules); \
	for m in $$modules; do \
		echo "== $$m"; \
		packages=$$(cd "$$m" && GOWORK=off $(GO) list ./...); \
		if [ -z "$$packages" ]; then echo "no packages, skipped"; continue; fi; \
		(cd "$$m" && GOWORK=off $(GO) vet ./... && GOWORK=off $(GO) test -count=1 ./...); \
	done

# wasm-size-budget builds both client/wasm flavors and asserts they stay within
# the budget. Override WASM_FULL_BUDGET_KB / WASM_TINY_BUDGET_KB to raise the
# bar for a planned-growth slice (require an ADR for any >10% bump).
wasm-size-budget:
	./scripts/check-wasm-size.sh

# wasm-heap-gate sends batches of signals through the page's code to every
# published production TinyGo runtime and fails if the WASM memory keeps growing,
# the runtime lacks the direct batch entry, or a batch that re-renders a deep
# island or carries deeply nested JSON overflows the system stack. It reuses the
# runtimes that wasm-size-budget leaves in ${TMPDIR:-/tmp}/gosx-wasm-size, and
# builds them when they are not there. See scripts/check-wasm-heap.sh.
wasm-heap-gate:
	./scripts/check-wasm-heap.sh

test-e2e:
ifdef E2E_SHARD
	GOSX_CI_GO="$(GO)" $(GO) run ./internal/citest browser $(E2E_SHARD)
else
	$(GO) test -tags e2e -timeout 30m ./e2e
endif

# test-perf-browser runs the perf driver's own browser tests.
#
# perf/ holds six test files behind `//go:build browser`, and until this target
# existed NOTHING in the repository passed -tags browser: not this file, not any
# workflow, not any script. So `go test ./perf/` reported "ok ... [no tests to
# run]" and 11 tests over about 505 lines never compiled. The first run under
# the tag failed: TestRecordGIF proved that Page.startScreencast captures
# nothing over a page that holds still, which broke `gosx perf --record` for
# every still page. See perf/record.go.
#
# The tag is correct and stays: these tests launch Chrome. This target is the
# thing that was missing.
#
# GOSX_REQUIRE_CHROME turns "Chrome not found" from a skip into a failure. Every
# test in perf/ needs a browser, so without it this target would print "ok" over
# zero executed tests — the same invisible pass the build tag produced. A plain
# `go test -tags browser ./perf/...` still skips, which is right for a machine
# without Chrome.
test-perf-browser:
	GOSX_REQUIRE_CHROME=1 $(GO) test -tags browser -timeout 10m ./perf ./perf/perftest
	GOSX_REQUIRE_CHROME=1 $(GO) test -tags browser -timeout 10m -run '^Test(RemoteBrowserEnvironmentSmoke|RuntimeJSONProbe)' ./perf/ouroboros

# Requires OUROBOROS_SMOKE_BASELINE to point at a committed smoke artifact.
# CI intentionally does not invoke this until that versioned browser capture lands.
test-ouroboros-smoke:
	$(SHELL) ./scripts/ouroboros-smoke-ci.sh

# Build the deployable docs bundle and prove the production server can serve
# the water route and its content-addressed Scene3D runtime assets.
test-water-prod:
	$(SHELL) ./scripts/prod-water-smoke.sh

test-desktop:
	GOWORK=off nice -n 10 $(GO) test ./desktop ./cmd/gosx -run 'Desktop|RunDesktop|NormalizeOptions|NewUnsupportedPlatform'
	GOWORK=off GOOS=windows GOARCH=amd64 nice -n 10 $(GO) test -c -o $(TMPDIR)/gosx-desktop-windows-amd64.test.exe ./desktop
	GOWORK=off GOOS=windows GOARCH=arm64 nice -n 10 $(GO) test -c -o $(TMPDIR)/gosx-desktop-windows-arm64.test.exe ./desktop
	GOWORK=off nice -n 10 $(GO) test ./desktop/sidecar
	GOWORK=off GOOS=windows GOARCH=amd64 nice -n 10 $(GO) test -c -o $(TMPDIR)/gosx-desktop-sidecar-windows-amd64.test.exe ./desktop/sidecar
	GOWORK=off GOOS=windows GOARCH=amd64 nice -n 10 $(GO) test -c -o $(TMPDIR)/gosx-cmd-windows-amd64.test.exe ./cmd/gosx
	GOWORK=off GOOS=windows GOARCH=arm64 nice -n 10 $(GO) test -c -o $(TMPDIR)/gosx-cmd-windows-arm64.test.exe ./cmd/gosx

# Windows-only. Run from WSL on a machine with Windows interop enabled.
test-desktop-windows-smoke:
	bash scripts/test-desktop-windows-smoke.sh

# Runs the Windows smoke plus runtime selection, production input policy,
# WebView2 arguments, HTML fullscreen, and executable-icon assertions.
test-desktop-windows-shipping-smoke:
	bash scripts/test-desktop-windows-smoke.sh --shipping-features

# Verifies signed direct-download updates from WSL against a local Windows client.
test-desktop-windows-update-smoke:
	bash scripts/test-wb-update-check-windows.sh

test-desktop-macos:
	mkdir -p build/desktop-test
	GOOS=darwin GOARCH=amd64 $(GO) test -c -o build/desktop-test/desktop-darwin-amd64.test ./desktop
	GOOS=darwin GOARCH=arm64 $(GO) test -c -o build/desktop-test/desktop-darwin-arm64.test ./desktop
	GOOS=darwin GOARCH=amd64 $(GO) test -c -o build/desktop-test/gosx-darwin-amd64.test ./cmd/gosx
	GOOS=darwin GOARCH=arm64 $(GO) test -c -o build/desktop-test/gosx-darwin-arm64.test ./cmd/gosx

perf-budget:
	mkdir -p $(dir $(PERF_OUT))
	$(GO) run ./cmd/gosx perf $(PERF_FLAGS) --budget $(PERF_BUDGET) --json $(PERF_URLS) > $(PERF_OUT)

perf-budget-ci:
	$(SHELL) ./scripts/perf-budget-ci.sh

# wire-gate builds a fresh `gosx init` app (plus one counter island) and the
# docs site for production, serves both, and checks every route in
# perf/budgets/wire.json: bytes on the wire by type, request count, largest
# inline script, and the compression, cache and cookie policies. No browser is
# involved, so the numbers are deterministic for a given build.
wire-gate:
	$(SHELL) ./scripts/wire-gate.sh

# wire-gate-update rewrites perf/budgets/wire.json to the current measurements.
# Limits only move down; a raise needs `-allow-raise` and a new reason in the
# route's raiseReason or raise map, which the CI ratchet check enforces.
wire-gate-update:
	WIRE_GATE_MODE=update $(SHELL) ./scripts/wire-gate.sh

test-water-profile-evidence:
	$(NODE) --test scripts/water-profile-evidence.test.mts
	$(NODE) scripts/water-profile-evidence.mts --check-config --budget $(WATER_EVIDENCE_BUDGET)

water-profile-evidence:
	$(NODE) scripts/water-profile-evidence.mts --url $(WATER_EVIDENCE_URL) --out-dir $(WATER_EVIDENCE_OUT) --budget $(WATER_EVIDENCE_BUDGET) $(WATER_EVIDENCE_FLAGS)

build-cli:
	$(GO) build ./cmd/gosx

build-desktop-windows:
	mkdir -p build
	GOOS=windows GOARCH=amd64 $(GO) build -o build/gosx-windows-amd64.exe ./cmd/gosx
	GOOS=windows GOARCH=arm64 $(GO) build -o build/gosx-windows-arm64.exe ./cmd/gosx

build-desktop-macos:
	mkdir -p build
	GOOS=darwin GOARCH=amd64 $(GO) build -o build/gosx-darwin-amd64 ./cmd/gosx
	GOOS=darwin GOARCH=arm64 $(GO) build -o build/gosx-darwin-arm64 ./cmd/gosx

build-runtime:
	$(GO) run ./cmd/gosx build-runtime build

# release-gate: cheap, always-on checks that make the next bad tag impossible.
# Each gate below exists because of a specific past incident:
#   1. `go run ./cmd/gosx release check` - internal/version, README, and CHANGELOG
#      drifted out of sync and sat wrong for four releases at v0.25.3 undetected.
#   2. go.mod replace-directive scan - `go run mod@version` fails outright when
#      go.mod contains ANY replace directive; this is what made v0.27.0 a bad tag.
#   3. tracked-filename scan - a stray file with a shell-redirect-style name broke
#      Go module zip creation and forced the v0.29.0 retraction.
#   4. repository hygiene - rejects tracked build artifacts, top-level scratch
#      outputs, and accidental binary/manifests that should not ship in the module.
#   5. docs deploy identity and transaction - prevents stale docs revisions,
#      overlapping deployment, or rollback from overwriting a newer successful
#      docs release.
#   6. governed release workflow topology - proves deploy-key material is scoped
#      to the tag step and the retired release workflow stays retired.
#   7. release tag ancestry regression - proves the default-branch lineage
#      contract accepts canonical release commits and rejects side-branch tags.
#   8. live release tag ancestry - when a release tag is present, that exact tag
#      commit must already be reachable from the fresh remote default branch.
#   9. perf budget CI wrapper - proves browser-lane failures preserve the
#      partial report/server log without hiding budget failures.
#   10. module-zip smoke (`git archive --format=zip`) - reproduces the exact
#      operation that broke v0.29.0 so a zip-breaking commit fails fast.
test-docs-deploy:
	sh scripts/deploy-gosx-docs-concurrency-test.sh
	sh scripts/deploy-gosx-docs-public-test.sh
	sh scripts/check-gosx-docs-deploy-source-test.sh
	sh scripts/check-gosx-docs-built-identity-test.sh
	sh scripts/deploy-gosx-docs-order-test.sh
	sh scripts/deploy-gosx-docs-gate-test.sh

test-release-workflow:
	sh scripts/check-release-workflow-topology.sh
	sh scripts/check-release-ci-test.sh
	sh scripts/check-release-source-truth-test.sh
	sh scripts/corpus/consumed_test.sh
	sh scripts/corpus/waived_test.sh
	sh scripts/corpus/run_test.sh
	bash scripts/corpus/receipt_test.sh
	GOWORK=off $(GO) test -count=1 ./scripts/corpus/receipt
	PYTHONDONTWRITEBYTECODE=1 python3 scripts/package-browser-runtime-test.py

test-release-ancestry:
	sh scripts/check-release-tag-ancestry-test.sh

test-repo-hygiene:
	GOWORK=off $(GO) test -count=1 ./internal/repohygiene
	sh scripts/check-repo-hygiene.sh --root .
	sh scripts/check-repo-hygiene-test.sh

test-perf-budget-ci:
	sh scripts/local-listen-overrides-test.sh
	sh scripts/perf-budget-ci-test.sh
	sh scripts/verify-perf-browser-identity-test.sh
	sh scripts/check-perf-browser-pin-test.sh
	PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts -p test_showcase_windows_cdp.py

release-gate:
	@echo "release-gate (1/10): go run ./cmd/gosx release check"
	$(GO) run ./cmd/gosx release check
	@echo "release-gate (2/10): go.mod replace-directive scan"
	@if grep -E '^replace ' go.mod; then \
		echo "release-gate: go.mod has a replace directive; 'go run mod@version' fails with any replace present (this is why v0.27.0 was a bad tag). Remove it before release."; \
		exit 1; \
	fi
	@echo "release-gate (3/10): tracked-filename scan"
	@bad="$$(git ls-files | grep -E '[:"|<>?*[:cntrl:]]' || true)"; \
	if [ -n "$$bad" ]; then \
		echo "release-gate: tracked filenames contain characters Go's module zip format rejects (a file like this broke v0.29.0's module zip and forced its retraction):"; \
		echo "$$bad"; \
		exit 1; \
	fi
	@echo "release-gate (4/10): repository hygiene"
	@$(MAKE) --no-print-directory test-repo-hygiene
	@echo "release-gate (5/10): docs deploy identity and transaction regression"
	@$(MAKE) --no-print-directory test-docs-deploy
	@echo "release-gate (6/10): governed release workflow topology"
	@$(MAKE) --no-print-directory test-release-workflow
	@echo "release-gate (7/10): release tag ancestry regression"
	@$(MAKE) --no-print-directory test-release-ancestry
	@echo "release-gate (8/10): live release tag ancestry"
	@sh scripts/check-release-tag-ancestry.sh --root .
	@echo "release-gate (9/10): perf budget CI wrapper regression"
	@$(MAKE) --no-print-directory test-perf-budget-ci
	@echo "release-gate (10/10): module-zip smoke (git archive --format=zip)"
	@git archive --format=zip -o /dev/null HEAD
	@echo "release-gate: all gates passed"

ci: test-api test-static test-deps test-pr-gates release-gate fmt-check verify-danmuji lint-deterministic test-ci-partitions test test-telemetry test-island-aot test-wasmgen test-perf-graph build-wasm-all test-telemetry-wasm test-water-prod wire-gate test-race test-fuzz-smoke test-js test-editor test-nested-modules test-wasm test-wasm-islands test-motion-parity test-physics-parity test-vm-parity test-temporal-metrics wasm-size-budget wasm-heap-gate test-shaders test-e2e test-perf-browser perf-budget-ci test-desktop test-desktop-macos build-cli build-desktop-windows build-desktop-macos build-runtime

.PHONY: test-assetmeasure
test-assetmeasure:
	GOWORK=off go test ./internal/assetmeasure ./cmd/gosx -run 'Test(AssetMeasure|Sidecar|Size)'

.PHONY: test-pagecaps
test-pagecaps:
	GOWORK=off go test ./internal/pagecaps ./cmd/gosx -run 'Test(PageCaps|Classify|Export.*Capabilities)'

.PHONY: test-perf-manifest
test-perf-manifest:
	GOWORK=off go test ./buildmanifest -run TestPerfAsset

.PHONY: test-perf-graph
test-perf-graph:
	GOWORK=off go test ./cmd/gosx ./buildmanifest ./island -run 'TestPerf(Graph|Asset)'
	GOWORK=off $(GO) test -tags '$(BOOTSTRAP_GRAMMAR_TAGS)' ./internal/runtimebundle -run TestPerfGraph
