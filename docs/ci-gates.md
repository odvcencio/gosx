# CI gates

What each check proves, how to run it on your machine, and where it runs. A
pull request needs the hosted `test` check, which waits for the jobs below.

A draft pull request runs only the fast jobs (`release-gate`, `static-analysis`, `dependencies`,
`api-gate`, `go-tests`, `go-desktop-fuzz`, the four `js-tests*` jobs and `shader-validation`). The `test` check fails on purpose for a draft, so it
reads as red until you mark the pull request ready for review.

## Hosted jobs and their Make targets

Run a gate locally with `make <target>`. Between them the gates need TinyGo,
Binaryen, Chrome, Node, `naga`, `glslangValidator`, `jq`, `curl`, `python3` and
`openssl`. The size gates
(`wasm-size-budget`, `wire-gate`) can also fail on your machine only because
your Go patch version differs from the one CI uses; compare against the CI
version before you chase the number. A page's compressed HTML also moves by a
few bytes whenever the content-hashed chunk URLs in it change, so a hand-raised
`htmlWireBytes` limit in `perf/budgets/wire.json` is the hosted measurement
plus 32 B, with the measurement and the run recorded in the route's `raise` note.

| Job (`.github/workflows/ci.yml`) | Make targets | What it proves |
|---|---|---|
| `release-gate` | `release-gate` | Release metadata, tag ancestry, the perf-budget wrapper and the module-zip smoke test are consistent. |
| `static-analysis` | `test-static` | No new staticcheck finding (SA, S1, U1000) in any module beyond `scripts/staticgate/baseline.txt`, and the baseline does not grow. |
| `dependencies` | `test-deps` | Every module is tidy and verified, each direct dependency has a written reason, and the change adds no known vulnerability. |
| `api-gate` | `test-api` | Every break of the exported Go API since the last release is written down as its package tier requires. See [STABILITY.md](STABILITY.md). |
| `commits-build` | `test-pr-gates`, `check-commits-build` | Each commit of a pull request builds, and passes `go vet` on the packages it changes. Over 20 commits it warns and passes. |
| `prove-fix` | `prove-fix` (the job runs `scripts/provefix` with the pull request's title and labels) | For a title that starts with `fix`, a new or edited test fails on the base commit and passes with the change. |
| `go-tests` | `fmt-check`, `lint-deterministic`, `verify-danmuji`, `test-ci-partitions`, `test-unit`, `test-telemetry`, `test-island-aot`, `test-wasmgen`, `test-editor` | Formatting; deterministic packages use no non-deterministic APIs; generated Danmuji tests are fresh; every package is in a test partition; the unit tests, including the package map freshness test; telemetry; AOT islands; wasm generation; the `editor` module. |
| `go-desktop-fuzz` | `test-fuzz-smoke`, `test-desktop` | Short fuzz runs; Windows desktop tests and cross-compile; the Azure Artifact Signing fake-tool test. |
| `go-nested-modules` | `test-nested-modules` | Every nested Go module (each `go.mod` below the root, found from the tree) passes `go vet` and `go test`. A module with no packages is skipped. |
| `desktop-macos` | none (runs `go test` natively on macOS runners) | The macOS desktop backend works on arm64 and amd64. |
| `go-race-tests` | `test-race-pr` (pull requests), `test-race` (pushes) | Race-detector runs on the shared-state packages, then on everything. |
| `go-race-cli` (pushes only) | `test-race-cli CLI_SHARD=0\|1\|2` | The `gosx` CLI tests under the race detector, in the same three shards. `test-race` leaves `cmd/gosx` to this job. |
| `go-cli-tests`, `-b`, `-c` | `test-cli CLI_SHARD=0\|1\|2`, `build-cli` | The `gosx` CLI, including production builds, split into three shards. |
| `go-runtime-without-bundles` (pushes only) | `test-without-bundles` | The tests that read runtime output pass in a copy of the tree with the committed bundles deleted, so they read built output only. |
| `js-tests`, `js-tests-b`, `js-tests-scene3d`, `js-tests-scene3d-b` | `test-js`, `test-js-node NODE_TEST_GROUP=...`, `test-perf-graph` | The browser runtime under Node, the bundle freshness check, and the perf graph. |
| `shader-validation` | `test-shaders` | Every test that uses `naga` or `glslangValidator` runs with both installed. The other jobs lack them, so there those shader checks skip or pass unchecked. |
| `wasm-tests` | `build-wasm-all`, `test-wasm`, `test-telemetry-wasm`, `test-wasm-islands`, `test-motion-parity`, `test-physics-parity`, `test-vm-parity`, `wasm-size-budget`, `wasm-heap-gate`, `test-water-prod` | Every package builds for js/wasm; wasm tests; the same bits on wasm and native; the wasm size and heap budgets; the production water smoke test. |
| `wire-gates` | `wire-gate` | The wire-size budgets for pages and runtime chunks. |
| `scene3d-v1-browser-renderer-proof`, `scene3d-v1-adapter-proof` | none (inline steps) | The Scene3D v1 contract in [scene3d-v1-support.md](scene3d-v1-support.md) holds in a real browser renderer and in the adapters. |
| `browser-tests`, `-b`, `-c` (pushes only) | `test-e2e E2E_SHARD=0\|1\|2`, `test-perf-browser`, `perf-budget-ci` | End-to-end tests in Chrome against the docs app, browser perf tests and the perf budgets. |
| `water-webgpu-certification` | none (runs `go test -tags e2e -run TestWater ./e2e`) | Water renders on a hardware WebGPU runner. Runs only when the repository sets `WATER_WEBGPU_RUNNER`. |
| `test` | none | The aggregate that branch protection requires. It passes only when every job above passed. |

## Other workflows

| Workflow | When it runs | What it proves |
|---|---|---|
| `pull-request.yml` | Every pull request, and when its title, text or labels change | The template is filled in and no unwanted files are tracked. |
| `nightly.yml` | Daily on `main`, or by hand | Browser, race, fuzz, benchmark and vulnerability runs that are too slow for a pull request. A failure opens one issue. |
| `corpus.yml` | Pull requests | The public consumer games still build and pass against this checkout. See `scripts/corpus/README.md`. |
| `determinism-arm64.yml` | When a deterministic package changes | The deterministic packages give the same results on arm64. |
| `release-governed.yml` | Manual (`ferrous-wheel run scripts/release.fw`) | Builds and publishes a release tag and release assets. A new tag needs a passing `ci` run on its commit and a passing newest `determinism-arm64` run on `main` (`scripts/check-release-ci.sh`). Fresh docs performance receipt verification is opt-in (`require_fresh_receipt`). |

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

`make ci` runs every Make target in the table above except `test-unit` and
`test-race-pr`, which are subsets of `test` and `test-race`. It does not run
the native macOS desktop job, the Scene3D v1 proofs, the water WebGPU
certification or the docs tutorial end-to-end test. It runs the
unsharded forms: `test` covers the CLI tests, and one `test-e2e` and one
`test-js` run instead of the shards. It takes a long time; run the targets for
the area you changed first.

## Two gates that live outside Make

- `scripts/corpus/run.sh` builds the private consumer games on demand (optional, not a release blocker). See `scripts/corpus/README.md`.
- The package map: `go run ./scripts/pkgmap --check` fails when
  [packages.md](packages.md) is stale.
