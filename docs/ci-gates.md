# CI gates

What each check proves, how to run it on your machine, and where it runs. A
pull request needs the hosted `test` check, which waits for the jobs below.
A maintainer also starts one more required check, and the branch must be up to
date with `main`.

A draft pull request runs only the fast jobs (`release-gate`, `static-analysis`, `dependencies`,
`api-gate`, `counters`, `go-tests`, `go-desktop-fuzz`, the four `js-tests*` jobs and `shader-validation`). The `test` check fails on purpose for a draft, so it
reads as red until you mark the pull request ready for review.

## Hosted jobs and their Make targets

Run a gate locally with `make <target>`. Between them the gates need TinyGo,
Binaryen, Chrome, Node, `naga`, `glslangValidator`, `danmuji`, OSMesa, `jq`,
`curl`, `python3` with numpy and `openssl`. The size gates
(`wasm-size-budget`, `wire-gate`) can also fail on your machine only because
your Go patch version differs from the one CI uses; compare against the CI
version before you chase the number. A page's compressed HTML also moves by a
few bytes whenever the content-hashed chunk URLs in it change, so a hand-raised
`htmlWireBytes` limit in `perf/budgets/wire.json` is the hosted measurement
plus 32 B, with the measurement and the run recorded in the route's `raise` note.

| Job (`.github/workflows/ci.yml`) | Make targets | What it proves |
|---|---|---|
| `release-gate` | `release-gate` | Release metadata, tag ancestry, the perf-budget wrapper and the module-zip smoke test are consistent. The tracked files hold no listed build output, plan, report or raw evidence by name, no unlisted file over 1 MB and no unlisted name at the top of the repository, and every workflow pins its actions and images. New allowlist lines are shown as warnings for the reviewer. |
| `static-analysis` | `test-static` | No staticcheck finding (SA, S1, U1000) in any Go module beyond `scripts/staticgate/baseline.txt`, and the baseline does not grow. `//lint:file-ignore` is refused, and only the files in `scripts/staticgate/generated.txt` may carry a "Code generated" line. Not analyzed: files behind opt-in build tags (such as `browser`, `race`, `gosx_native_render` or `gosx_padtest`), and TinyGo-only files outside `client/wasm` and its imports. TinyGo tags are checked with the Go type checker, not TinyGo. Every package and its tests type-check for js/wasm. |
| `dependencies` | `test-deps` | Go modules only. Each is tidy and verified and replaces nothing but the root module. Each direct or tool dependency is listed, with a reason, for the modules that require it. The change adds no known vulnerability on linux/amd64, js/wasm, windows/amd64 or darwin/arm64. Not checked: npm packages, test files, other platforms and build tags, and new standard library vulnerabilities on a pull request (the scheduled run fails for those). A vulnerability the base reaches on one of the four targets does not count as new on another. |
| `api-gate` | `test-api` | Every break of the exported Go API since the last release that the gate can see, on Linux and js/wasm builds, is written down as its package tier requires. It does not see declarations built only for other platforms. Needs full history and tags. See [STABILITY.md](STABILITY.md). |
| `counters` | `test-counters` | No count of work in the server, realtime and editor benchmarks is more than 2% worse than `perf/bench/ledger.json`, and the ledger is not loosened against `origin/main`'s without a reason. `COUNTER_BASE` names another ref. The numbers are from Linux. |
| `commits-build` | `test-pr-gates`, `check-commits-build` | Each commit of a pull request builds on Linux with the default build tags, `go vet` passes on the packages it changes and the packages that import them (nested modules included), and a change to TypeScript or the bundle builder still builds the browser bundles. A failure the parent commit already has is not counted. Code that only js/wasm, Windows, macOS or `-tags e2e` compiles is not checked per commit, nor are tests two imports away from a change. Over 20 commits it checks the newest 20 and names the others in a warning. |
| `prove-fix` | `prove-fix` (the job runs `scripts/provefix` with the pull request's title and labels) | For a title that says it is a fix (`fix`, `fixes`, `fixed`, `fixing`, `bugfix`, `bug fix`, `hotfix`), a test fails on the base commit and passes with the change, unless a maintainer added the label `no-regression-test`. A change to documentation, comments, CI files, tools or tests only passes without a proof. A Go test that was red and now passes counts even if the change does not edit it; a Node test counts only if the change edits its file. A test that only fails to build on the base is no proof. A new JavaScript helper reached through `import * as` can look like a proof, so the reviewer checks it. Browser tests run only when nothing else proves the fix, for at most 5 minutes. A test that hangs on the base costs up to 4 minutes, and the job stops at 30. |
| `go-tests` | `fmt-check`, `lint-deterministic`, `verify-danmuji`, `test-ci-partitions`, `test-unit`, `test-telemetry`, `test-island-aot`, `test-wasmgen`, `test-editor` | Formatting; deterministic packages use no non-deterministic APIs; generated Danmuji tests are fresh; every package is in a test partition; the Scene3D v1 corpus contract; the unit tests, including the package map freshness test; telemetry; AOT islands; wasm generation; the `editor` module. |
| `go-desktop-fuzz` | `test-fuzz-smoke`, `test-desktop` | Short fuzz runs; Windows desktop tests and cross-compile; the Azure Artifact Signing fake-tool test. |
| `go-nested-modules` | `test-nested-modules` | Every nested Go module (each `go.mod` below the root, found from the tree) passes `go vet` and `go test`. A module with no packages is skipped. |
| `desktop-macos` | none (runs `go test` natively on macOS runners) | The macOS desktop backend works on arm64 and amd64. |
| `go-race-tests` | `test-race-pr` (pull requests), `test-race` (pushes) | Race-detector runs on the shared-state packages, then on everything. |
| `go-race-cli` (pushes only) | `test-race-cli CLI_SHARD=0\|1\|2` | The `gosx` CLI tests under the race detector, in the same three shards. `test-race` leaves `cmd/gosx` to this job. |
| `go-cli-tests`, `-b`, `-c` | `test-cli CLI_SHARD=0\|1\|2`, `build-cli` | The `gosx` CLI, including production builds, split into three shards. |
| `go-runtime-without-bundles` (pushes only) | `test-without-bundles` | The tests that read runtime output pass in a copy of the tree with the committed bundles deleted, so they read built output only. |
| `js-tests`, `js-tests-b`, `js-tests-scene3d`, `js-tests-scene3d-b` | `test-js`, `test-js-node NODE_TEST_GROUP=...`, `test-perf-graph` | The browser runtime under Node, the bundle freshness check, and the perf graph. |
| `shader-validation` | `test-shaders`, `test-temporal-metrics` | With `naga` and `glslangValidator` installed, it runs the Node tests that name either one, and the Go tests with `Naga` in their name. The other jobs lack the tools, so there those checks skip or pass unchecked. It also tests the temporal reference image metrics. |
| `wasm-tests` | `build-wasm-all`, `test-wasm`, `test-telemetry-wasm`, `test-wasm-islands`, `test-motion-parity`, `test-physics-parity`, `test-vm-parity`, `wasm-size-budget`, `wasm-heap-gate`, `test-water-prod` | Every package of the root module builds for js/wasm; wasm tests; the same bits on wasm and native; the wasm size and heap budgets; the production water smoke test. |
| `wire-gates` | `wire-gate` (and `node perf/memory/run.mts --software`) | The wire-size budgets for pages and runtime chunks, and the page memory limits over repeated mounts. |
| `scene3d-v1-browser-renderer-proof`, `scene3d-v1-adapter-proof` | none (inline steps) | The Scene3D v1 contract in [scene3d-v1-support.md](scene3d-v1-support.md) holds in a real browser renderer and in the adapters. |
| `browser-tests`, `-b`, `-c` (ready pull requests that touch browser paths, and pushes) | `test-e2e E2E_SHARD=0\|1\|2`, `test-perf-browser`, `perf-budget-ci` | End-to-end tests in Chrome against the docs app, browser perf tests and the perf budgets. The picture tests listed in `browserNightly` (`internal/citest/browser.go`) run only at night. |
| `water-webgpu-certification` | none (runs `go test -tags e2e -run TestWater ./e2e`) | Water renders on a hardware WebGPU runner. Runs only when the repository sets `WATER_WEBGPU_RUNNER`. |
| `test` | none | The aggregate that branch protection requires. It passes when every job above has passed, or was skipped because it does not apply to the change. |

## Other workflows

| Workflow | When it runs | What it proves |
|---|---|---|
| `pull-request.yml` | Every pull request, and when its title, text or labels change | The template is filled in (check `description`). A red check does not block a merge until the repository requires it. |
| `nightly.yml` | Daily on `main`, or by hand | Browser, race, fuzz, benchmark and vulnerability runs that are too slow for a pull request, and each pinned action commit matches the version in its comment. A failure opens one issue. |
| `corpus.yml` | Pull requests that change Go or client files, or by hand | The public consumer games still build and pass against this checkout. See `scripts/corpus/README.md`. |
| `determinism-arm64.yml` | When a deterministic package changes | The deterministic packages give the same results on arm64. |
| `windows-scene-parity.yml` | Pushes to `main` that touch rendering, desktop or client paths, or by hand | The Scene3D pictures match on a Windows GPU host. |
| `release-governed.yml` | Manual (`ferrous-wheel run scripts/release.fw`) | Builds and publishes a release tag and release assets. A new tag needs a passing `ci` run on its commit and a passing newest `determinism-arm64` run on `main` (`scripts/check-release-ci.sh`). Fresh docs performance receipt verification is opt-in (`require_fresh_receipt`). |

Only `dependabot[bot]` skips the pull request text check. The check reads code
blocks, code spans, comments and `<pre>` as GitHub does, but reads other HTML
blocks, such as `<div>`, as Markdown, and reads HTML that shows nothing as text.

The repository check reads names and sizes only: an evidence file under a new
name inside an existing folder can pass, and the total size of a change is left to
the reviewer. The workflow checks in `internal/repohygiene` do not read the
Dockerfile of a local docker action, or images that a `run:` script pulls.

## What a green `test` check does not prove

- **No real GPU.** GitHub's runners have none. Many WebGPU tests run on
  Chrome's software renderer instead; the ones that need real hardware skip.
  `water-webgpu-certification` runs some of those, and only when
  `WATER_WEBGPU_RUNNER` is set.
- **Skipped tests count as passed.** `test-unit`, `test-race`, `test-cli` and
  `test-e2e` list what they skipped, and why, at the end of the log and on the
  run's summary page. The other targets do not.
- **`determinism-arm64` is separate.** It can fail while `test` is green. The
  release check reads it.

## Running everything locally

`make ci` runs every Make target in the table above except `test-unit`,
`test-race-pr` and `test-without-bundles`, `test-race-cli`, `prove-fix` and
`check-commits-build`. The first two are subsets of `test` and `test-race`, and
the last two judge a pull request. It does not run
the native macOS desktop job, the Scene3D v1 proofs, the water WebGPU
certification or the docs tutorial end-to-end test. It runs the
unsharded forms: `test` covers the CLI tests, and one `test-e2e` and one
`test-js` run instead of the shards. It takes a long time; run the targets for
the area you changed first.

## Two gates that live outside Make

- `scripts/corpus/run.sh` builds the private consumer games on demand (optional, not a release blocker). See `scripts/corpus/README.md`.
- The package map: `go run ./scripts/pkgmap --check` fails when
  [packages.md](packages.md) is stale.
