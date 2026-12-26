# CI gates

What each check proves, how to run it on your machine, and where it runs. A
pull request needs the hosted `test` check, which waits for the jobs below.
A maintainer also starts one more required check, and the branch must be up to
date with `main`.

A draft pull request runs only the fast jobs: `release-gate`, `static-analysis`,
`dependencies`, `api-gate`, `go-tests`, `go-tests-b`, `go-tests-c`, the five
`js-tests*` jobs (when their domain changes) and `shader-validation` (when
`scene3d` changes). The `test` check fails on purpose for a draft, so it reads
as red until you mark the pull request ready for review.

Heavy suites (`go-desktop-fuzz`, `desktop-macos`, `go-race-tests`,
`go-race-cli`, `go-cli-tests`, `-b`, `-c`, `go-runtime-without-bundles`,
`wasm-tests`, `wasm-size-gates`, `wire-gates`, `scene3d-v1-browser-renderer-proof`,
`scene3d-v1-adapter-proof`, `browser-tests` and `browser-tests-b`) skip on
pull requests and run on every `push` to `main` and `workflow_dispatch`.
`scripts/check-release-ci.sh` still requires a passing `ci.yml` run on the
release commit before publishing a tag.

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
| `release-gate` | `release-gate` | Release metadata, tag ancestry, the perf-budget wrapper and the module-zip smoke test are consistent. No tracked file is build output, a plan, a report, notes or raw evidence by name; none is over 1 MB and no name is new at the top of the repository without a line in `scripts/repo-hygiene-allowlist.txt`. New lines there are shown as warnings for the reviewer. Every workflow pins its actions and images. |
| `static-analysis` | `test-static` | No staticcheck finding (SA, S1, U1000) in any Go module beyond `scripts/staticgate/baseline.txt`, and the baseline does not grow. Every package and its tests type-check for js/wasm and Windows. |
| `dependencies` | `test-deps` | Every Go module is tidy and verified and replaces only modules of this repository. Each direct or tool dependency has a written reason in `scripts/depgate/dependencies.txt`. The change adds no known vulnerability on linux/amd64, js/wasm, windows/amd64 or darwin/arm64. |
| `api-gate` | `test-api` | Every break of the exported Go API since the last release that the gate can see, on Linux and js/wasm builds, is written down as its package tier requires. It does not see declarations built only for other platforms. Needs full history and tags. See [STABILITY.md](STABILITY.md). |
| `commits-build` | `test-pr-gates`, `check-commits-build` | Each commit of a pull request builds on Linux, and `go vet` passes on the packages it changes and the packages that import them, nested modules included. A change to TypeScript or the bundle builder still builds the browser bundles. A failure that the parent commit already has does not count. `test-pr-gates` runs on PRs that change the gate scripts (`pr_gates` domain). |
| `prove-fix` | `prove-fix` (the job runs `scripts/provefix` with the pull request's title and labels) | For a title that says it is a fix (`fix`, `fixes`, `fixed`, `fixing`, `bugfix`, `bug fix`, `hotfix`; not before a hyphen, as in `Fixed-point` or `fix-ups`, and not `Fixed timestep`), a test fails on the base commit and passes with the change, unless a maintainer added the label `no-regression-test`. |
| `go-tests`, `go-tests-b`, `go-tests-c` | `fmt-check`, `lint-deterministic`, `verify-danmuji`, `test-ci-partitions`, `test-unit` (`UNIT_SHARD=0\|1\|2`), `test-telemetry`, `test-island-aot`, `test-wasmgen`, `test-editor` | Formatting; deterministic packages use no non-deterministic APIs; generated Danmuji tests are fresh; every package is in a test partition; the Scene3D v1 corpus contract; the unit tests split across three shards (including the package map freshness test in shard 0); telemetry; AOT islands; wasm generation; the `editor` module. |
| `go-desktop-fuzz` (pushes only) | `test-fuzz-smoke`, `test-desktop` | Short fuzz runs; Windows desktop tests and cross-compile; the Azure Artifact Signing fake-tool test. |
| `go-nested-modules` | `test-nested-modules`, `test-netplay-webrtc` | Every nested Go module (each `go.mod` below the root, found from the tree) passes `go vet` and `go test`. A module with no packages is skipped. `netplay/webrtc` also runs under `-race` via `test-netplay-webrtc`. The job installs Mesa's software Vulkan driver, so the tests of `desktop/nativegpu` and `render/gpu/native` draw pictures there. `GOSX_REQUIRE_GPU=1` makes those of `desktop/nativegpu` fail without it. |
| `desktop-macos` (pushes only) | none (runs `go test` natively on macOS runners) | The macOS desktop backend works on arm64 and amd64. |
| `go-race-tests` (pushes only) | `test-race RACE_SHARD=0\|1\|2\|3` | The whole repository except `cmd/gosx` under the race detector, in four shards by package. |
| `go-race-cli` (pushes only) | `test-race-cli` (`CLI_SHARD`) | The `gosx` CLI tests under the race detector, in a matrix of 3 shards. `test-race` leaves `cmd/gosx` to this job. |
| `go-cli-tests`, `-b`, `-c` (pushes only) | `test-cli CLI_SHARD=0\|1\|2`, `build-cli` | The `gosx` CLI, including production builds, split into three shards. The first shard also runs the documentation example tests and the first-app tutorial, and builds the documentation site with `gosx build --dev ./examples/gosx-docs`. |
| `go-runtime-without-bundles` (pushes only) | `test-without-bundles` (`BUNDLE_PART=cli\|other`) | No browser bundle is committed, and the tests that read runtime output pass in a fresh copy of the tree. |
| `js-tests`, `js-tests-b`, `js-tests-scene3d`, `js-tests-scene3d-b`, `js-tests-scene3d-c` | `test-js`, `test-js-node NODE_TEST_GROUP=...` (`NODE_TEST_SHARD`), `test-perf-graph` | The browser runtime under Node, the bundle freshness check, and the perf graph. The three `js-tests-scene3d*` jobs each run a 2-way `NODE_TEST_SHARD` matrix. |
| `shader-validation` | `test-shaders`, `test-temporal-metrics` | With `naga` and `glslangValidator` installed, it runs the Node tests that name either one, the Go tests with `Naga` in their name, and `scripts/validate-scene-detail-shaders.mts`. The other jobs lack the tools, so there those checks skip or pass unchecked. It also tests the temporal reference image metrics. |
| `wasm-tests` (pushes only) | `build-wasm-all`, `test-wasm`, `test-telemetry-wasm`, `test-wasm-islands`, `test-motion-parity`, `test-physics-parity`, `test-vm-parity`, `test-water-prod` | Every package of the root module builds for js/wasm; wasm tests; the same bits on wasm and native; the production water smoke test. |
| `wasm-size-gates` (pushes only) | `wasm-size-budget`, `wasm-heap-gate` | The wasm size and heap budgets of the production runtimes. |
| `wire-gates` (pushes only) | `wire-gate` (and `node perf/memory/run.mts --software`) | The wire-size budgets for pages and runtime chunks, and the page memory limits over repeated mounts. |
| `scene3d-v1-browser-renderer-proof`, `scene3d-v1-adapter-proof` (pushes only) | none (inline steps) | The Scene3D v1 contract in [scene3d-v1-support.md](scene3d-v1-support.md) holds in a real browser renderer and in the adapters. |
| `browser-tests`, `browser-tests-b` (pushes only) | `test-e2e` (`E2E_SHARD`), `test-perf-browser`, `perf-budget-ci` | End-to-end tests in Chrome against the docs app, browser perf tests and the perf budgets. The end-to-end tests run in 10 shards: `browser-tests` has shard 0 with the perf steps, and `browser-tests-b` is a matrix of the other 9. |
| `water-webgpu-certification` | none (runs `go test -tags e2e -run TestWater ./e2e`) | Water renders on a hardware WebGPU runner. Runs only on `main` or `master`, and only when the repository sets `WATER_WEBGPU_RUNNER`. |
| `test` | none | The aggregate that branch protection requires. It passes when every job above has passed, or was skipped because it does not apply to the change. |

## Other workflows

| Workflow | When it runs | What it proves |
|---|---|---|
| `pull-request.yml` | Every pull request, and when its title, text or labels change | The template is filled in (check `description`). A red check does not block a merge until the repository requires it. |
| `corpus.yml` | Pull requests that change Go or client files, or by hand | The public consumer games still build and pass against this checkout. See `scripts/corpus/README.md`. |
| `determinism-arm64.yml` | When a deterministic package changes | The deterministic packages give the same results on arm64. |
| `go-next.yml` | Pushes to `main`, pull requests that change this workflow, or by hand | The unit tests pass on the next Go release, today the 1.28 release candidate, and the SIMD code behind the tag `gosx_simd` works there. It blocks neither merges nor releases. The file lists the tests it leaves out and why. |
| `native-scene-parity.yml` | Pull requests that touch the native renderer or its example, or by hand | A typed scene opens in a native window on Vulkan, Metal and Direct3D 12, and its picture matches Chrome's WebGPU picture within fixed limits. Hosted runners have no graphics card, so Linux and Windows render in software. |
| `windows-scene-parity.yml` | Pushes to `main` that touch rendering, desktop or client paths, or by hand | The Scene3D pictures match on a Windows GPU host. |
| `release-governed.yml` | Manual (`ferrous-wheel run scripts/release.fw`) | Builds and publishes a release tag and release assets. A new tag needs a passing `ci` run on its commit and a passing newest `determinism-arm64` run on `main` (`scripts/check-release-ci.sh`). On a commit with a passing push or manual `ci` run it leaves out the unit and CLI tests, which that run covers (the unit tests still run with `require_fresh_receipt`); any other commit gets them in full. Fresh docs performance receipt verification is opt-in (`require_fresh_receipt`). |

## Limits of the pull request checks

**`static-analysis`**

- It does not analyze files behind the tags `race`, `ignore`, `forcedred`,
  `gosx_devinspector`, `gosx_simd`, `water_smoke`, `docs_tutorial`, `chrome`,
  `scene_webview` and `scene_chrome`. TinyGo and browser runtime tags are applied only to
  `client/wasm` and what it imports, and the Go type checker reads them, not
  TinyGo.
- `//lint:file-ignore` is refused. Only the files in
  `scripts/staticgate/generated.txt` may carry a "Code generated" line or a
  `//line` directive.
- After you rename a folder, commit or stage the move, then run
  `make test-static-update`. If the package holds a deprecated function, its
  accepted uses count as new.
- A helper with a TinyGo variant that only a test calls is reported as unused.
  Put `//lint:ignore U1000 <reason>` on it.
- An upgrade of staticcheck can add a function that it leaves without a caller
  to the baseline. A compile error does not say which system it came from.

**`dependencies`**

- A failure that says `this change is not at fault` means that the network, the
  machine or the scanner failed. Run the job again.
- It does not scan npm packages, test files, build tags other than the browser
  runtimes', or linux/arm64, darwin/amd64 and windows/arm64.
- Known vulnerabilities in the standard library do not fail it.
  `go run ./scripts/depgate -scheduled` reports them.
- An old finding stays old in its own folder or after a folder move. Splitting or
  merging modules shows it as new, and a move also excuses the same finding in
  another new module.

**`commits-build`**

- It uses the default build tags on Linux. Code that only js/wasm, Windows, macOS
  or `-tags e2e` compiles is not checked for each commit, and neither is a test
  that is two or more imports away from the change.
- Over 20 commits, it checks the newest 20 and names the others in a warning.

**`prove-fix`**

- A change to documentation, comments, CI files, tools or tests only passes
  without a proof.
- A Go test that was red and now passes counts even if the change does not edit
  it. A Node test counts only if the change edits its file. A test that only fails
  to build on the base is no proof.
- A new JavaScript helper reached through `import * as` can look like a proof, so
  the reviewer checks it.
- The job has no TinyGo. It runs a test that only TinyGo is meant to build with
  the standard compiler: a pass can prove the fix, and a failure on both sides is
  not judged.
- Browser tests run only when nothing else proves the fix, for at most 5 minutes.
  A test that hangs on the base costs up to 4 minutes, and the job stops at 30.

**`description`**

- It checks that the text is filled in, not that it is true. A reason of several
  lines counts once for each line, so it can explain that many boxes.
- It reads code blocks, code spans, comments and `<pre>` as GitHub does. It reads
  other HTML blocks, such as `<div>`, as Markdown, and HTML that shows nothing on
  the page, such as `<br>`, as text.
- Only `dependabot[bot]` skips it.

**Files and workflows** (in `release-gate` and `go-tests`)

- The repository check reads names and sizes only. An evidence file under a new
  name inside an existing folder can pass, and the total size of a change is left
  to the reviewer.
- The workflow rules do not read the Dockerfile of a local docker action or the
  images that a `run:` script pulls. They have no network, so they cannot tell
  whether a pinned commit is the release its comment names.
- The wiring test (`internal/ciscope`) reads the workflow files. It does not see
  a gate that is switched off another way, such as `exit 0` in front of a gate
  line or a changed Makefile recipe.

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
certification, the docs tutorial end-to-end test or `gosx build --dev` for the
documentation site, which `wire-gate` and `test-water-prod` build for
production. It runs the unsharded forms: `test` covers the CLI tests, and one
`test-e2e` and one `test-js` run instead of the shards. It takes a long time;
run the targets for the area you changed first.

## Two gates that live outside Make

- `scripts/corpus/run.sh` builds the private consumer games on demand (optional, not a release blocker). See `scripts/corpus/README.md`.
- The package map: `go run ./scripts/pkgmap --check` fails when
  [packages.md](packages.md) is stale.
