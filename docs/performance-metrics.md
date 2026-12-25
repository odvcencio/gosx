# Performance measurement availability

`gosx perf` activates its profiling tab before navigation, including when connected to an existing browser through `CHROME_WS_URL`. A background tab can load successfully while the browser withholds paint and animation-frame samples. Keep the profiling tab visible during collection.

JSON page reports include `metricAvailability`. Each boolean records whether the associated measurement was collected, independently of its numeric value:

- `navigation` requires a navigation-timing entry; `heap` requires a reported heap size. `hydration` identifies observed hydration records or active profiling instrumentation.
- `lcp` and `fid` require an actual paint or input entry. A page without input has no FID measurement.
- `cls` and `longTasks` require a supported observer and a visible measurement window. Zero shifts, long tasks, or blocking time are valid measurements when collection succeeded.
- `network` requires a successful resource-timing query. An empty resource list can be a measured zero.
- `runtimeCounters` and `sceneFrames` identify available instrumentation counters. A counter can be available even when its value is zero.

Scene render percentiles and first-submit duration additionally require a positive `frameStats.count`. Dropped-frame estimates require recorded animation-frame intervals. These CPU and display-opportunity samples do not certify hardware GPU performance.

The profiling observer keeps a bounded set of CPU submit samples even when a page clears its own performance entries. For a route with a visible end state, pass `--wait-for '<selector>'` to wait for that state after navigation. The wait uses the route timeout and runs before initial collection and any scripted interactions.

Each observed Scene3D mount reports its first submitted frame with no pending resources under `scene.mounts[].firstCompleteFrame`. The report includes milliseconds since navigation, the renderer's own elapsed time, and the number of resources that failed before that frame. Recovery events leave the startup measurement intact.

A mount that lost its WebGPU device reports how often, and when it first noticed, under `scene.mounts[].deviceLoss`. A scene drawn in an offscreen worker names the loss in its `data-gosx-scene3d-offscreen-fallback` attribute instead. A lost device counts as a renderer recovery, whether WebGPU or WebGL draws next: `gosx perf --budget` measures the page once more in a fresh browser. If that recovers too, every missed budget except `network_kb` is inconclusive instead of failed, and a missing measurement still fails. A render stall that a new WebGPU renderer ends does not count as a recovery, because a slow page causes one itself.

Use `scene_first_complete_frame_ms` to budget the time from navigation until every observed mount has submitted its first complete frame. Pair it with `scene_failed_resources == 0` to catch failed textures, models, or pipelines. The failure count sums those first-frame observations across mounts. Both metrics are unavailable when an observed mount has yet to report or the profiler sees no mounts. A deferred mount that has yet to activate can fall outside the sampling window.

Required budget assertions fail when their measurement is unavailable. An explicitly optional metric, such as `gpu_total_p95?`, can be skipped. Renderer recovery does not exempt missing evidence; the existing recovery policy only applies to measurements that were actually recorded. Budget thresholds are unchanged.

Older reports lack `metricAvailability`. Nonzero measurements and recorded samples remain usable, but an isolated default zero is insufficient evidence. Recollect the report when a required metric is unknown. A neighboring nonzero measurement does not establish the availability of a default zero. In Go-created reports, set availability only for measurements that were actually captured, including legitimate zeros.

Human-readable output marks unavailable measurements. `gosx perf compare` includes a metric only when both reports contain evidence for it; its `unavailable` list identifies metrics recorded in only one report. Missing candidate data therefore cannot appear as a 100% improvement.
