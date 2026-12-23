# Check browser memory

From the checkout root, build the production docs app with TinyGo and the standard Go compiler installed. The probe uses its runtime, counter and smoke solver assets. Use a Chromium build with WebGPU support and Node.js 22.23.4 or newer.

```sh
npm ci --prefix client/runtime --ignore-scripts
export GOSX_PLAYWRIGHT_CORE="$PWD/client/runtime/node_modules/playwright-core"
export GOSX_CHROME_BIN=/path/to/chrome
GOWORK=off go run ./cmd/gosx build --prod ./examples/gosx-docs
node --test perf/memory/*.test.mts
node perf/memory/run.mts --software --output memory.json
```

Omit `--software` to use the hardware browser lane. To investigate one page type, add `--only scene3d/js-webgpu`. The full run checks all 16 page types. The hardware reference uses the page limits in `perf/budgets/gosx.budget.json`. CI checks the same fixtures under SwiftShader with separate limits in `perf/budgets/memory.swiftshader.json`. Both use the desktop CPU proxy. These limits do not certify mobile devices. A missing field or a single sample above its cap fails the run. Zero is an enforced limit.

Each trial gets a fresh browser context with the profile's viewport, pixel ratio and CPU multiplier. Each page runs six interactions. Scene fixtures alternate object counts and dispose the previous mount on the same page. The shared variants run the TinyGo engine. The Go solver runs in the page realm so the same meter can observe its memory. The video fixture plays a local canvas stream.

## What the numbers mean

- The probe forces a garbage collection after each heap reading. V8 collects on its own schedule, so without this the readings change from run to run.
- JS peak is the largest sampled used heap. A reading holds live memory and the garbage left since the reading before it. Garbage of earlier interactions does not add up.
- JS settled is the last heap reading. It is taken 250 ms after the final operation, after one more collection, so it holds live memory only. Garbage made during that wait is not counted.
- WASM peak tracks observable linear memory, including imported and exported memory. It does not include inaccessible module-private allocations or separate worker heaps.
- GPU initial is the first positive live allocation sample, or zero if the page made no tracked allocations. Peak includes allocations between samples. Estimates cover tracked WebGPU and WebGL2 resources. Driver overhead and video decoder residency are outside this measurement.
- Combined peak uses the largest sum of JS, WASM and GPU bytes sampled together. Peaks at different times do not add together. Short spikes between observations can be missed.

## Measure the registered routes

For a canonical build, use the same loopback servers and producer digests as `gosx budget check`. Export `GOSX_BUDGET_PRODUCER_SHA256_DOCS` and `GOSX_BUDGET_PRODUCER_SHA256_SCAFFOLD` from those builds.

```sh
node perf/memory/routes.mts --docs http://127.0.0.1:8743 \
  --scaffold http://127.0.0.1:8742 --output routes.json
```

Pass `--memory-report routes.json` to `gosx budget check`. Set `--backend webgpu` or `--backend webgl2` on the probe when the base report selects that backend. Otherwise it measures both and keeps the common engine observations together. The checker matches the commit, profile, toolchain, fixture catalog, combined artifact digest and every route variant. The private report holds absolute samples separately from the paired timing experiment. Its measurements cannot excuse a paired sample above a cap.

## Recalibrate

Use `--calibrate` to collect fresh observations for review. This never changes the budget. A calibration file cannot serve as a canonical route report. Keep each device, workload and browser configuration separate when measuring variance. Use ten fresh contexts for SwiftShader calibration and five per hardware workload. For each metric add the larger of the observed range and 20% of the high-water mark, rounding that margin up to a 64 KiB boundary. Take the largest applicable cap across workloads for the page type. Validate the proposed limits with another run before updating the defaults.
