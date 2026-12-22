# Benchmarks

Two tools live here. `make bench` measures GoSX alone and compares two runs of it. The [browser harness](#cross-engine-browser-harness) compares Scene3D with other engines.

## Benchmark GoSX

```sh
make bench                      # quick run of every part
make bench BENCH_FULL=1         # every 3D scene, several trials, medians and spread
make bench-3d                   # one part: server, realtime, editor, page or 3d
make bench-compare BEFORE=before.json AFTER=after.json
```

Each run writes `build/bench/report.json` (change it with `BENCH_OUT=...`) and prints a short table.

### How long a run takes

Measured on 22 December 2026 on machines that were busy with other work. A quick run is meant to take about a minute on an idle machine; that has not been measured.

| Run | Time | Machine and load |
|---|---|---|
| Quick, the `server`, `realtime` and `editor` parts | about 2 minutes | MacBook Pro, 14 CPUs, busy |
| Quick, the `3d` part | about half a minute | Intel Core Ultra 9 285, 20 CPUs, software rendering, busy |
| The `page` part alone | about 5 minutes | MacBook Pro, 14 CPUs, busy, with a filled Go build cache |
| Full | not measured | |

| Part | What it runs |
|---|---|
| `server` | Go benchmarks in `route`, `markup`, `server` and `client/vm` |
| `realtime` | Go benchmarks in `hub`, `crdt` and `netplay` |
| `editor` | Go benchmarks in `lsp` |
| `page` | Bytes and requests per page. It does the work of `make wire-gate` and `make wire-pages`: it builds the docs site and two copies of the starter app for production, serves them and counts. A page over its wire budget still reports its counts. The builds take minutes, so a quick run of every part skips them; `make bench BENCH_PART=page` and a full run do them. |
| `3d` | Scene3D mounts in headless Chromium. A quick run has three scenes: cold start, 10,000 moving meshes, and 100,000 instances with a moving camera. A full run adds 10,000 still meshes and one moving mesh, the GPU-driven variants, foliage, water wakes, the visibility buffer, the offscreen worker, two XR views, and the GoSX cases of the cross-engine harness, which need `pnpm install --frozen-lockfile` in `perf/scene3d_bench/browser`. |

The report keeps two kinds of rows apart:

- **Counts** are allocations, bytes, draw calls, uploads, passes, pipelines and requests. They barely depend on the machine, so compare them between any two runs. `BENCH_COMPARE_FLAGS=-fail-on-count-increase` makes `bench-compare` exit 1 when one rose.
- **Timings** never fail a command. Each one records the machine, the browser, a software or hardware GPU, and the load average. Compare timings only between runs on the same idle machine.

`bench-compare` lists the parts and scenes that the later run left out instead of counting them as lost, so a quick run compares with a full one. `bench-compare` marks a change smaller than the measured spread as `noise`. A timing from a single trial has no spread and is marked `one trial`, so use full runs to compare timings. `gosx perf compare before.json after.json` prints the same table.

A feature that does not work yet appears as `not available` with the reason, and does not fail the run. A feature counts as working when its pass or pipeline ran (GPU-driven rendering: when the mount reports it active); the pixel tests in `e2e` check what it draws.

The browser renders in software by default. Pass `BENCH_FLAGS=-hardware` to use the GPU. Set `GOSX_CHROME_BIN` to choose a browser; without it the newest installed Playwright headless shell is used. Other `gosxbench run` flags (`-scenes`, `-runtime-root`, `-go-overlay`, `-wire-report`) go in `BENCH_FLAGS` too. `-go-overlay` is a `go test -overlay` file and `-runtime-root` a prebuilt bundle root, which together measure an older source state without a second checkout. The page builds use the checkout, so with either flag the page part is `not available` unless `-wire-report` names a report to read.

### The counter gate

`make test-counters` measures the `server`, `realtime` and `editor` benchmarks and fails when a count in `perf/bench/ledger.json` got more than 2% worse or was not measured. It runs on Linux only, because the ledger holds Linux numbers. Counts that differed between repeated runs are listed under `leftOut` with the difference seen, and nothing gates them.

`make test-counters COUNTER_FLAGS=-write` updates the file. Making an entry worse or removing it also needs `-reason="..."`, and the gate compares the file with the one on `COUNTER_BASE` (default `origin/main`) to check that the reason is new.

## Cross-engine browser harness

The browser harness runs isolated trials for GoSX, Three.js, Babylon.js, PlayCanvas and Bevy. Each output directory contains `report.json`. Compare results from the same fixture and conditions.

### Setup

Use Node.js 24 and pnpm 10.34.5. Run these commands at the repository root to build GoSX and install the pinned browser dependencies.

```sh
GOWORK=off make build-bootstrap
cd perf/scene3d_bench/browser
pnpm install --frozen-lockfile
```

The runner uses Playwright Core. Set `SCENE3D_TOOLS_DIR` to the browser tooling directory or `GOSX_PLAYWRIGHT_CORE` to its Playwright Core module. Set `GOSX_CHROME_BIN` or `CHROME_BIN` to select a Chromium executable. Hardware trials need a working GPU adapter.

Return to the repository root. This software smoke test checks the runner and output images.

```sh
node perf/scene3d_bench/browser/run.mts --software \
  --engines=gosx,three --cases=1k-unique-meshes --modes=uncapped \
  --backends=webgpu --warmup=1 --frames=2 --trials=1 \
  --out=scene3d-smoke
```

`--software` uses SwiftShader and cannot be combined with a shared CDP browser. Never compare software results as hardware performance.

### Matched hardware trials

This command runs the same workload, backend, frame settings, modes and trial counts for each selected engine. Use a fresh output path for every run.

```sh
node perf/scene3d_bench/browser/run.mts \
  --engines=gosx,three,babylon,playcanvas \
  --cases=cold-start-first-frame,1k-unique-meshes,100k-instances,10k-animated-objects,10k-animated-agents,fast-camera \
  --modes=uncapped,presented --backends=webgpu --trials=5 \
  --width=1280 --height=720 --warmup=60 --frames=240 \
  --out=scene3d-hardware-run
node perf/scene3d_bench/browser/summarize.mts scene3d-hardware-run/report.json
```

Select `--backends=webgpu` or `--backends=webgl2` explicitly. Compare only matching backends, dimensions, fixtures, browser/device, quality and software/hardware conditions. GoSX must be built for its selected backend. Bevy is optional and WebGPU-only. Build its pinned wasm target and wasm-bindgen output in `perf/scene3d_bench/bevy` if including it, then pass `--bevy=...` or set `GOSX_BEVY_DIR`.

`10k-animated-objects` moves ten thousand objects. `10k-animated-agents` updates six rigid parts for each of ten thousand agents. Each engine computes the same 60,000 transforms from a fixed 60 Hz clock and submits them for rendering. This includes pose generation, CPU updates and buffer uploads. Skinned rigs need separate workloads. The unique-mesh fixtures use independent copies of one shape. `100k-instances` and `1m-instances` reuse geometry across instances. Check each trial’s `status` and `reason` before comparing results.

### Profile static geometry

The GoSX adapter marks a fixed mesh list with a positive `bundle.staticMeshRevision`. Set it only when the mesh objects, visibility, bounds and transforms stay fixed between frames. Increment it after changes. Materials and lights update independently. Leave the revision unset for mutable geometry.

The `fast-camera` fixture pans across a fixed scene. It uses the same retained camera update as a mounted scene. A pan parallel to the image plane of an unrotated camera, a field-of-view change or an orthographic zoom can reuse immutable mesh records. A rotation, a change in view depth or clipping planes, a level-of-detail group or a projected overlay requires a fresh bundle. Use `profile.mts --case=fast-camera --mutable-meshes` to measure full rebuilds.

Run the same profile with and without `--mutable-meshes` to compare planner costs. Use separate output directories.

```sh
node perf/scene3d_bench/browser/profile.mts --software --case=10k-unique-meshes --out=retained
node perf/scene3d_bench/browser/profile.mts --software --case=10k-unique-meshes --mutable-meshes --out=mutable
```

### Audited hardware and matrix

To supply a hardware profile, save JSON with nonempty `target`, `os`, `browser`, `driver`, `gpu` and `device` strings. Choose one of `NVIDIA-high Windows`, `NVIDIA-mid Windows`, `AMD Windows`, `AMD Linux`, `Intel integrated`, `Apple Silicon Chrome`, `Apple Silicon Safari`, `iPhone Safari`, `Adreno Chrome` or `Mali Chrome`. The runner checks the OS, browser family, selected backend and GPU family against captured evidence. Record the device model, driver and performance tier separately from the machine’s own system information. A browser may hide those details. The runner rejects software rendering and fallback adapters for hardware profiles.

```sh
node perf/scene3d_bench/browser/run.mts \
  --engines=gosx,three,babylon,playcanvas --cases=1k-unique-meshes \
  --modes=presented --backends=webgpu --trials=5 \
  --hardware-profile=hardware-profile.json --out=scene3d-audited
node perf/scene3d_bench/browser/matrix.mts scene3d-audited/report.json
```

`matrix.mts` groups evidence by target, backend, browser and renderer. It marks missing profiles as unassigned. For each workload it uses the fastest peer with at least three paired trials. A `peerOverGoSX` value of 1.25 means the peer took 25% longer. The matrix keeps presented and uncapped means separate.

### Measurements and cautions

The runner defaults to five engines including Bevy, four fixtures, two modes, WebGPU, 1280 by 720, 60 warmup frames, 240 measured frames and three trials. Engine names are `gosx`, `three`, `babylon`, `playcanvas` and `bevy`. Unknown names and malformed options are rejected. Reserved names including `500-skinned-rigs`, `pbr-postfx-hero`, `10m-splats`, `streamed-world`, `dynamic-indoor-gi`, `vegetation-overdraw` and `ocean-weather` are reported unsupported because they have no fixture. Unsupported combinations are not performance results.

Normal trials retain every measured CPU and frame-time observation. `--soak-seconds=N` extends the trial to at least N seconds while retaining a bounded, paired reservoir of up to 8192 CPU/frame samples. Soak monitor records are separately bounded. Use identical soak lengths when comparing sustained runs.

During a soak the runner queries the browser version every 12 seconds over the existing debugging connection. This keeps long trials connected through idle relays without running code on the page. If a query fails or remains unanswered for 36 seconds, the runner saves completed trials, marks the report with `interrupted: true` and exits with an error. Rerun the interrupted workload before comparing results.

`uncapped` replays frames without waiting for presentation and drains submitted work every eight frames. `presented` follows the browser presentation path. Deterministic replay timestamps are not measured display timestamps. A separately replayed GPU timestamp metric is available on WebGPU when timestamp queries are supported. `--no-gpu-timer` disables it. GPU timestamps measure submitted command-buffer work, including device copies, and exclude presentation, so they are not whole-frame latency.

First-frame times include script loading, import, initialization and visibility checks. The runner counts requested local resources and estimates compressed sizes at Brotli quality 4. These sizes exclude the shared driver. The offline runner cannot measure network latency, caching or server compression.

Use `--capture` to save captured RGBA frames under their content hashes in the output directory. Reports contain frame hashes and visual comparisons. Inspect the screenshots and `visualMatch` before interpreting performance. Moving workloads capture three points in their sequence. The animated-agent comparison requires three distinct poses. The runner rotates engine order by round to spread warm-cache effects. The summarizer pairs unlit trials without antialiasing only when the animation clock, fixture, hardware and browser match. It lists exclusions separately. A successful process does not mean every row is comparable.

Record browser, OS, GPU, driver, selected backend, dimensions and operating conditions with comparisons. Do not combine browser builds, devices, backends, resolutions, fixture settings or software and hardware runs as though matched. Repeat trials and inspect distributions, outliers, exclusions and visual checks.
