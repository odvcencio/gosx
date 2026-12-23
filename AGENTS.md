# Contributing to GoSX (agents and people)

## Upstream first

When a game needs a system that is not gameplay (game loop host, input mapping, camera, loading, settings, saves, rooms, audio mixing, asset build), build it in GoSX first and use it from there. Do not add a local copy. If GoSX's version does not fit, fix GoSX.

Do not add specs, plans, roadmaps or reports to the repo; they do not belong in the repo. `docs/` holds user guides and references only.

Write only generic engine code here: no game rules, names or assets. When you move a system out of a game, strip all of those.

New to the repository? Start with [CONTRIBUTING.md](CONTRIBUTING.md) for setup and first steps.

## Rules that always hold

- Write the test first and see it fail for the right reason. Test behaviour.
- Do not skip, loosen or delete a test, gate or budget to get a pass. Finish a feature; do not hide it behind a switch to avoid its failures.
- New browser code is TypeScript. `internal/repohygiene` fails on new hand-written JavaScript.
- Do not edit generated files by hand. Change the source and run its command.
- Every claim needs a command and a number or result, written in the pull request. Do not commit evidence files.
- Do not claim a browser, GPU or renderer backend that you did not run.
- Budgets and ratchets only move down: `perf/budgets/wire.json`, the type-check ratchets and the allowlists.
- A change to a gate (a check that can fail a pull request) comes with a test that shows one case it passes and one it fails.
- A new shell or Python test is run by a Make target or a workflow.
- A new package needs a row in `scripts/pkgmap/layers.txt`. Then run `go run ./scripts/pkgmap` to update `docs/packages.md`.
- A new file in `docs/` needs a link in `docs/README.md`.
- Every package must build for `js/wasm`. Packages marked `//gosx:deterministic` must give the same bits on every platform.

## Before you push: the checks that fail a pull request

Run the rows that apply, from the repository root. CI runs on Linux. Path groups decide which jobs run; a change to a workflow, `Makefile`, `go.mod`, `go.sum` or `scripts/check-release-*` turns all of them on. [docs/ci-gates.md](docs/ci-gates.md) explains each job, and `.github/workflows/ci.yml` has the exact path lists. Node rows need `cd client/runtime && npm ci` first.

| Check | Command | When it applies |
| --- | --- | --- |
| Whitespace | `git diff --check origin/main...HEAD` | Every pull request. |
| Format | `make fmt-check` | Every pull request. |
| Release gate | `make release-gate` | Every pull request. |
| Deterministic linter | `make lint-deterministic` | Every pull request. |
| Generated test files | `make verify-danmuji` | Every pull request. |
| Test partitions | `make test-ci-partitions` | Every pull request. |
| Go unit tests | `make test-unit` | Every pull request. |
| Contract tests | `make test-telemetry test-island-aot test-wasmgen test-editor` | Every pull request. |
| Scene3D v1 contract | `go test ./scene/harness -run '^TestV1CorpusContract' -count=1` | Every pull request. |
| Exported API | `make test-api` | Every pull request (job `api-gate`): compares the exported Go API with the last release. Needs full history and `git fetch --tags` from the main repository. |
| Static analysis | `make test-static` | Every pull request (job `static-analysis`). After fixing an old finding, run `make test-static-update`. |
| Dependencies | `make test-deps` | Every pull request (job `dependencies`): checks dependencies, including known vulnerabilities. |
| Work counts | `make test-counters` | Every pull request (job `counters`). The ledger holds Linux numbers. |
| Proof of a fix | `make prove-fix BASE=origin/main` | Ready for review (job `prove-fix`), when the title says it is a fix: a test must fail on the base commit and pass with the fix. |
| Every commit builds | `make check-commits-build BASE=origin/main` | Ready for review (job `commits-build`). |
| Pull request gate tests | `make test-pr-gates` | Ready for review (job `commits-build`). Run it when you change `scripts/provefix`, `scripts/prtext` or `scripts/check-commits-build.sh`. |
| Pull request text | `make check-pr-text BODY=<file with your text>` | Every pull request (check `description`): each template section and box is filled in. |
| Race tests | `make test-race-pr` | Ready for review. |
| `gosx` command tests | `make test-cli CLI_SHARD=0`, then `1` and `2` | Ready for review. Needs TinyGo. |
| Documentation examples | `go test ./examples/gosx-docs/...` | Ready for review. |
| Fuzz smoke | `make test-fuzz-smoke` | `server`, `telemetry`, `session`, `crdt`, `physics`, `route`, `client/vm`. |
| Desktop | `make test-desktop` | `desktop` and the desktop parts of `cmd/gosx`. |
| Nested modules | `make test-nested-modules` | Ready for review: a folder with its own `go.mod`. |
| Bundles current | `go run -tags "grammar_subset grammar_subset_typescript" ./cmd/buildbootstrap --check` | Browser runtime sources. Fix with `make build-bootstrap` and commit the result. |
| Browser runtime | `make test-js NODE_TEST_GROUP=runtime`, `make test-perf-graph`, `go test -count=1 ./perf/budgets` | `client`, `island`, `server`, `hydrate`, `perf` and the bundle builder. |
| Other Node tests | `make test-js-node NODE_TEST_GROUP=other` | The same paths. |
| 3D Node tests | `make test-js-node NODE_TEST_GROUP=scene3d`, then `scene3d-b`; `node --test --test-concurrency=2 dev/studio_ui/*.test.mts perf/scene3d_bench/browser/*.test.mts` | `scene`, the Scene3D runtime, `engine`, `assetpipe`, `vessel`, `motion`, `physics`. |
| Shaders | `make test-shaders` | The same 3D paths. Needs naga and glslangValidator. |
| WebAssembly | `make build-wasm-all test-wasm test-wasm-islands test-telemetry-wasm` | Ready: `client/wasm`, `client/vm`, `client/runtime/wasm`, `client/js/*parity*`, `ir`, `island`, `cmd/gosx`, `game`, `crdt`, `hub`, `netplay`, `motion`, `physics`, `det`, `vessel`. |
| Same results on every target | `make test-motion-parity test-physics-parity test-vm-parity` | The same WebAssembly paths. |
| WebAssembly size and heap | `make wasm-size-budget wasm-heap-gate` | The same WebAssembly paths. Needs TinyGo. |
| Production water page | `make test-water-prod` | The same WebAssembly paths. |
| Network budgets | `make wire-gate` | Ready: browser runtime, WebAssembly, `route`, `router`, `server`, `session`, `auth`, `form`, `scene`, `examples`. Needs TinyGo and Binaryen. |
| Browser tests | `GOSX_REQUIRE_CHROME=1 make test-e2e E2E_SHARD=0`, then `1` and `2` | Ready: the Scene3D and host runtimes, the bundle builder, `scene`, `e2e`, `island`, `hydrate`. Needs Chrome and TinyGo; without the variable a missing Chrome is a skip. |
| Perf driver and budgets | `make test-perf-browser perf-budget-ci` | The same paths. Needs Chrome. |
| Page memory probe | `node --test perf/memory/*.test.mts` | With network budgets. CI also runs `perf/memory/run.mts` with a pinned Chromium. |
| First-app tutorial and docs site | `go test -tags docs_tutorial -run '^TestFirstAppTutorialBuildsAndServesEveryStep$' -timeout 40m ./examples/gosx-docs`, then `make build-cli && ./gosx build --dev ./examples/gosx-docs` | Ready for review. Needs TinyGo. |
| Ouroboros media | `GOSX_CHROME_BIN=<Google Chrome> go test ./examples/ouroboros-corpus -run '^TestFixtureMP4BrowserLoadsMetadata$' -count=1` | With the browser tests. Needs a Chrome with the MP4 codec. |
| Temporal reference metrics | `make test-temporal-metrics` | The 3D paths. Needs numpy. |

CI also runs the Scene3D v1 browser proofs (3D paths) and a native macOS GUI test (`scripts/test-desktop-macos-gui.py`, desktop paths); their steps are in `ci.yml`.

## Kinds of change, and when each is done

| Change | Where | Done when |
| --- | --- | --- |
| Bug fix | Where the fault is, not where it shows | A new test fails on the base commit and passes with the fix, and the pull request shows both results. |
| Server rendering | `route`, `server`, `render`, `markup`, `ir`, `transpile` | A test compares the HTML. If compiled and interpreted rendering both serve it, both give the same bytes. Errors are tested too. |
| Browser runtime and islands | `client`, `island`, `hydrate` | Types check, Node tests pass, bundles are current, and a browser test covers what a user sees. Bytes shipped are reported. |
| Realtime | `hub`, `room`, `crdt`, `netplay` | Race tests pass. Tests cover reconnect, a slow or hostile client, and message order. Limits on size and rate are tested. |
| Renderer and shaders | `client/runtime/scene3d`, `render`, `engine` | Shaders validate. A browser pixel test shows the feature changes the picture on the backends you claim. The pull request has pictures and counts. |
| Go scene API | `scene` | Go tests cover the lowered output, and the browser reads every new field. A field that the browser drops is not done. |
| Public API | Any exported symbol | See "Breaking an exported API". The package tier and migration step are in the pull request, and `CHANGELOG.md` has an entry. A break in a `stable` package is also listed in `.github/api-breaks.txt`. |
| Generated files | `client/runtime/bundle.lock.json`, `*_danmuji_test.go`, `docs/packages.md`, golden files | Rebuilt with their command, and the diff holds only what the source change explains. |
| Documentation | `docs/`, root `*.md` | Every command was run. Every claim can be checked. `go test ./examples/gosx-docs` passes. |

## What a pull request must show

1. What changes for a user, and why, in the first lines.
2. The approach, and what was rejected.
3. Proof: a command or scenario for each claim, with its result before and after.
4. Counts for speed, size, memory, startup or network use, when they can change.
5. Pictures on WebGL2 and WebGPU for a visible 3D change, looked at by the author.
6. Breaking changes, with the package tier and the migration step.
7. What was not verified, the risk, and how to undo the change.

A fix that cannot have a test needs the label `no-regression-test`, which a maintainer adds, and a line `no regression test: <reason>` in the text.

Reviewers check the claims against the code.

## Ask a maintainer first

Do not decide these yourself.

- Raising a budget or ratchet, or adding to an allowlist or exception list.
- Removing or weakening a test, gate or required check.
- Adding a dependency to the root module (see [MODULES.md](MODULES.md)).
- Breaking the API of a `stable` package, or changing a package's tier ([docs/STABILITY.md](docs/STABILITY.md)).
- Publishing a release.

## Releases

Ship releases from a clean `origin/main` using Ferrous Wheel:

    ferrous-wheel run scripts/release.fw

This runs `go run ./cmd/gosx release check` and `make release-gate` (whose ten cheap checks each guard against a past release incident; see the Makefile comment above the target), dispatches `.github/workflows/release-governed.yml`, and watches it publish the tag and release assets. Both the script and the workflow refuse a new tag on a commit that CI has not passed (`scripts/check-release-ci.sh`). Pass `--dry-run` to preview, `--skip-local-gate` if you just ran the gate, or `--fresh-receipt` to require a freshly measured docs performance receipt in CI.

The consumer corpus (`scripts/corpus/run.sh`) is optional and on-demand rather than a release blocker; run it when auditing downstream game compatibility (`scripts/corpus/README.md`). Hosted CI (`.github/workflows/corpus.yml`) runs only the public consumers.

## Breaking an exported API

GoSX is pre-v1, so clean breaks are allowed. Before you change an exported symbol, find its callers in this repo and in the consumers, migrate the in-repo callers, and list each consumer break in the PR.
