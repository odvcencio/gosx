// Scene3D Bench instrumentation runs before the deferred runtime bootstrap.
interface TimingStats { min: number; p50: number; p95: number; max: number; mean: number }
interface RendererState {
  mounted: boolean;
  fallback: string | null;
  error: string | null;
  gpuDriven: { requested: boolean; active: boolean; reason: string | null };
}
interface OverlayElements {
  current?: HTMLElement | null;
  mean?: HTMLElement | null;
  p50?: HTMLElement | null;
  p95?: HTMLElement | null;
  max?: HTMLElement | null;
  samples?: HTMLElement | null;
  fps?: HTMLElement | null;
  rafP95?: HTMLElement | null;
  hist?: HTMLElement | null;
  spark?: HTMLElement | null;
  status?: HTMLElement | null;
  prevRow?: HTMLElement | null;
  prevVal?: HTMLElement | null;
}
interface PrevSnapshot { workload: string; p95: number | null; max: number | null; samples: number }
interface GalleryPanel extends HTMLElement { sampleExhibits?: (time: number) => unknown }
interface GalleryMount extends HTMLElement { __gosxScene3DHandle?: GosxSceneHandle }

	(function() {
	  if (typeof window === "undefined") return;
	  window.__gosx_scene3d_perf = true;

	  var BUF_LEN = 240;
	  var buf = new Float64Array(BUF_LEN);
	  var bufIdx = 0;
	  var bufCount = 0;
	  var lastSampleMs = 0;
	  var rafBuf = new Float64Array(BUF_LEN);
	  var rafIdx = 0;
	  var rafCount = 0;
	  var lastRAF = 0;
	  var detectedGPU = "unavailable";
	  var selectedBackend = "starting";
	  var syncBackend = function(): RendererState | null { return null; };
	  var disposed = false;
	  var rafID = 0;
	  var overlayTimer: ReturnType<typeof setInterval> | undefined;
	  var perfObserver: PerformanceObserver | null = null;
	  var galleryObserver: MutationObserver | null = null;

	  // 16.7ms == one frame at 60fps. Used only to colour-code the p95/max/
	  // rAF-p95 readouts; CPU submit is a fraction of a frame so this is a
	  // guide, not a claim that the whole frame missed its budget.
	  var FRAME_BUDGET_MS = 1000 / 60;

	  // FPS sparkline: a separate, longer ring buffer than rafBuf (which is
	  // sized for the 240-sample / ~4s CPU submit window) so the sparkline can
	  // cover roughly the last 10 seconds of rAF cadence regardless of display
	  // refresh rate. Each slot pairs an instantaneous fps value with the
	  // wall-clock time it was sampled so painting can prune to the window.
	  var FPS_BUF_LEN = 900;
	  var FPS_WINDOW_MS = 10000;
	  var fpsBuf = new Float64Array(FPS_BUF_LEN);
	  var fpsTimeBuf = new Float64Array(FPS_BUF_LEN);
	  var fpsIdx = 0;
	  var fpsCount = 0;

	  // sessionStorage key used to hand a snapshot of this tab's CPU submit
	  // stats to the next full-page load when the operator clicks a workload
	  // link. Never blended into the live ring buffer — only ever shown as a
	  // labeled "prev workload" comparison row.
	  var PREV_SNAPSHOT_KEY = "gosx-scene3d-bench:prev-snapshot";

	  function push(duration: number) {
	    buf[bufIdx] = duration;
	    bufIdx = (bufIdx + 1) % BUF_LEN;
	    if (bufCount < BUF_LEN) bufCount++;
	  }
	  // pushFPS records an instantaneous fps sample (derived from a single
	  // rAF interval) alongside the wall-clock time it was taken, into the
	  // longer-lived sparkline ring buffer.
	  function pushFPS(now: number, intervalMs: number) {
	    if (!(intervalMs > 0)) return;
	    fpsBuf[fpsIdx] = 1000 / intervalMs;
	    fpsTimeBuf[fpsIdx] = now;
	    fpsIdx = (fpsIdx + 1) % FPS_BUF_LEN;
	    if (fpsCount < FPS_BUF_LEN) fpsCount++;
	  }
	  function computeStats() {
	    return statsFrom(buf, bufCount);
	  }
	  function computeRAFStats() {
	    return statsFrom(rafBuf, rafCount);
	  }
	  function statsFrom(source: Float64Array, count: number): TimingStats | null {
	    if (count === 0) return null;
	    var sorted = new Float64Array(count);
	    for (var i = 0; i < count; i++) sorted[i] = source[i];
	    Array.prototype.sort.call(sorted, function(a, b) { return a - b; });
	    var sum = 0;
	    for (var j = 0; j < count; j++) sum += sorted[j];
	    return {
	      min: sorted[0],
	      p50: sorted[Math.min(count - 1, Math.floor(count * 0.5))],
	      p95: sorted[Math.min(count - 1, Math.floor(count * 0.95))],
	      max: sorted[count - 1],
	      mean: sum / count,
	    };
	  }

	  var els: OverlayElements = {};
	  function mountOverlay() {
	    els.current  = document.getElementById("bench3d-current");
	    els.mean     = document.getElementById("bench3d-mean");
	    els.p50      = document.getElementById("bench3d-p50");
	    els.p95      = document.getElementById("bench3d-p95");
	    els.max      = document.getElementById("bench3d-max");
	    els.samples  = document.getElementById("bench3d-samples");
	    els.fps      = document.getElementById("bench3d-fps");
	    els.rafP95   = document.getElementById("bench3d-raf-p95");
	    els.hist     = document.getElementById("bench3d-histogram");
	    els.spark    = document.getElementById("bench3d-fps-sparkline");
	    els.status   = document.getElementById("bench3d-action-status");
	    els.prevRow  = document.getElementById("bench3d-prev-row");
	    els.prevVal  = document.getElementById("bench3d-prev");
	    var reset = document.getElementById("bench3d-reset");
	    if (reset) {
	      reset.addEventListener("click", function() {
	        bufIdx = 0; bufCount = 0; rafIdx = 0; rafCount = 0; lastRAF = 0;
	        fpsIdx = 0; fpsCount = 0;
	        if (els.current) els.current.textContent = "—";
	        if (els.mean)    els.mean.textContent    = "—";
	        if (els.p50)     els.p50.textContent     = "—";
	        if (els.p95)   { els.p95.textContent     = "—"; els.p95.className = ""; }
	        if (els.max)   { els.max.textContent     = "—"; els.max.className = ""; }
	        if (els.samples) els.samples.textContent = "0";
	        if (els.fps)     els.fps.textContent     = "—";
	        if (els.rafP95){ els.rafP95.textContent  = "—"; els.rafP95.className = ""; }
	        if (els.hist)    els.hist.textContent    = "";
	        if (els.spark)   els.spark.textContent   = "";
	      });
	    }
	    var copy = document.getElementById("bench3d-copy");
	    if (copy) copy.addEventListener("click", copySnapshot);
	    var download = document.getElementById("bench3d-download");
	    if (download) download.addEventListener("click", downloadSnapshot);
	  }

	  function fmt(ms: number | null) {
	    if (typeof ms !== "number" || !isFinite(ms)) return "—";
	    if (ms < 1) return (ms * 1000).toFixed(0) + "µs";
	    return ms.toFixed(2) + "ms";
	  }

	  // barClass returns the CSS class suffix for a frame time value.
	  function barClass(ms: number) {
	    if (ms <= 8)  return "healthy";
	    if (ms <= 16) return "nominal";
	    if (ms <= 33) return "stretched";
	    return "dropping";
	  }

	  // budgetClass colour-codes a millisecond value against FRAME_BUDGET_MS
	  // (16.7ms / 60fps): "calm" comfortably under budget, "warning"
	  // approaching it, "hot" over it. Used for the p95/max/rAF-p95 stat text,
	  // not the histogram bars (which use their own, looser barClass scale).
	  function budgetClass(ms: number) {
	    if (typeof ms !== "number" || !isFinite(ms)) return "";
	    if (ms <= FRAME_BUDGET_MS * 0.6) return "calm";
	    if (ms <= FRAME_BUDGET_MS) return "warning";
	    return "hot";
	  }

	  // fpsBarClass returns the CSS class suffix for an instantaneous fps
	  // sample in the sparkline. Thresholds mirror the 60fps budget: healthy
	  // near/above 60fps, sliding down through dropped-frame territory.
	  function fpsBarClass(fps: number) {
	    if (typeof fps !== "number" || !isFinite(fps)) return "dropping";
	    if (fps >= 55) return "healthy";
	    if (fps >= 45) return "nominal";
	    if (fps >= 24) return "stretched";
	    return "dropping";
	  }

	  // paintHistogram renders up to 60 bars into the SVG element.
	  function paintHistogram(svg: Element | null | undefined) {
	    if (!svg || bufCount === 0) return;
	    var BARS = 60;
	    var viewW = 240;
	    var viewH = 40;
	    var gap   = 1;
	    var barW  = (viewW - (BARS - 1) * gap) / BARS;

	    // Collect the most-recent min(bufCount, BARS) samples in chronological order.
	    var count = Math.min(bufCount, BARS);
	    var samples: number[] = [];
	    // bufIdx points at the NEXT write slot, so walk backwards count steps.
	    for (var i = count - 1; i >= 0; i--) {
	      var idx = ((bufIdx - 1 - i) % BUF_LEN + BUF_LEN) % BUF_LEN;
	      samples.push(buf[idx]);
	    }

	    // Find max for scaling (floor at 1ms to avoid divide-by-zero).
	    var maxVal = 1;
	    for (var k = 0; k < samples.length; k++) {
	      if (samples[k] > maxVal) maxVal = samples[k];
	    }

	    // Build SVG rects as a string to do a single innerHTML assignment.
	    var svgNS = "http://www.w3.org/2000/svg";
	    // Remove old children.
	    while (svg.firstChild) svg.removeChild(svg.firstChild);

	    for (var b = 0; b < samples.length; b++) {
	      var val = samples[b];
	      var h   = Math.max(2, Math.round((val / maxVal) * viewH));
	      var x   = b * (barW + gap);
	      var y   = viewH - h;
	      var rect = document.createElementNS(svgNS, "rect");
	      rect.setAttribute("x",      x.toFixed(1));
	      rect.setAttribute("y",      y.toFixed(1));
	      rect.setAttribute("width",  barW.toFixed(1));
	      rect.setAttribute("height", String(h));
	      rect.setAttribute("class",  "scene3d-bench__bar--" + barClass(val));
	      svg.appendChild(rect);
	    }
	  }

	  // paintFPSSparkline renders the last ~FPS_WINDOW_MS of instantaneous
	  // rAF-derived fps samples as a bar sparkline, aria-hidden — the
	  // adjacent "rAF cadence" / "rAF p95" stat rows are its text
	  // equivalent. Auto-scaled like paintHistogram, so it shows relative
	  // variance over the window rather than absolute fps (read that from
	  // the stat rows).
	  function paintFPSSparkline(svg: Element | null | undefined, now: number) {
	    if (!svg || fpsCount === 0) return;
	    var BARS = 80;
	    var viewW = 240;
	    var viewH = 32;
	    var gap   = 1;

	    // Walk backwards from the most recent sample, stopping at the window
	    // edge or once we run out of buffered samples.
	    var windowSamples: number[] = [];
	    for (var i = 0; i < fpsCount; i++) {
	      var idx = ((fpsIdx - 1 - i) % FPS_BUF_LEN + FPS_BUF_LEN) % FPS_BUF_LEN;
	      if (now - fpsTimeBuf[idx] > FPS_WINDOW_MS) break;
	      windowSamples.push(fpsBuf[idx]);
	    }
	    if (windowSamples.length === 0) return;
	    windowSamples.reverse(); // chronological order, oldest first

	    // Cap the bar count for render cost; keep only the most recent BARS.
	    var samples = windowSamples.length > BARS
	      ? windowSamples.slice(windowSamples.length - BARS)
	      : windowSamples;
	    var barW = (viewW - (samples.length - 1) * gap) / samples.length;

	    var maxVal = 1;
	    for (var k = 0; k < samples.length; k++) {
	      if (samples[k] > maxVal) maxVal = samples[k];
	    }

	    var svgNS = "http://www.w3.org/2000/svg";
	    while (svg.firstChild) svg.removeChild(svg.firstChild);

	    for (var b = 0; b < samples.length; b++) {
	      var val = samples[b];
	      var h   = Math.max(2, Math.round((val / maxVal) * viewH));
	      var x   = b * (barW + gap);
	      var y   = viewH - h;
	      var rect = document.createElementNS(svgNS, "rect");
	      rect.setAttribute("x",      x.toFixed(1));
	      rect.setAttribute("y",      y.toFixed(1));
	      rect.setAttribute("width",  barW.toFixed(1));
	      rect.setAttribute("height", String(h));
	      rect.setAttribute("class",  "scene3d-bench__fpsbar--" + fpsBarClass(val));
	      svg.appendChild(rect);
	    }
	  }

	  function updateOverlay() {
	    syncBackend();
	    var stats = computeStats();
	    var rafStats = computeRAFStats();
	    if (stats) {
	      if (els.mean)    els.mean.textContent    = fmt(stats.mean);
	      if (els.p50)     els.p50.textContent     = fmt(stats.p50);
	      if (els.p95)   { els.p95.textContent     = fmt(stats.p95); els.p95.className = "scene3d-bench__stat--" + budgetClass(stats.p95); }
	      if (els.max)   { els.max.textContent     = fmt(stats.max); els.max.className = "scene3d-bench__stat--" + budgetClass(stats.max); }
	      if (els.samples) els.samples.textContent = String(bufCount);
	      paintHistogram(els.hist);
	    }
	    if (rafStats && rafStats.mean > 0) {
	      if (els.fps) els.fps.textContent = (1000 / rafStats.mean).toFixed(1) + " fps";
	      if (els.rafP95) {
	        els.rafP95.textContent = fmt(rafStats.p95);
	        els.rafP95.className = "scene3d-bench__stat--" + budgetClass(rafStats.p95);
	      }
	    }
	    paintFPSSparkline(els.spark, performance.now());
	  }

	  function sampleRAF(now: number) {
	    if (disposed) return;
	    if (lastRAF) {
	      var interval = now - lastRAF;
	      rafBuf[rafIdx] = interval;
	      rafIdx = (rafIdx + 1) % BUF_LEN;
	      if (rafCount < BUF_LEN) rafCount++;
	      pushFPS(now, interval);
	    }
	    lastRAF = now;
	    rafID = requestAnimationFrame(sampleRAF);
	  }

	  function snapshot() {
	    var overlay = document.getElementById("bench3d-overlay");
	    var renderer = syncBackend();
	    return {
	      schema: "gosx.scene3d-bench.v1",
	      capturedAt: new Date().toISOString(),
	      workload: overlay ? overlay.getAttribute("data-workload") : "unknown",
	      backend: selectedBackend,
	      rendererMounted: !!(renderer && renderer.mounted),
	      rendererFallback: renderer ? renderer.fallback : null,
	      rendererError: renderer ? renderer.error : null,
	      gpuDriven: renderer ? renderer.gpuDriven : null,
	      gpu: detectedGPU,
	      cpuSubmitMs: computeStats(),
	      cpuSamples: bufCount,
	      rafFrameMs: computeRAFStats(),
	      rafSamples: rafCount,
	      userAgent: navigator.userAgent,
	    };
	  }

	  function setActionStatus(message: string) {
	    if (!els.status) return;
	    els.status.textContent = message;
	    setTimeout(function() { if (els.status) els.status.textContent = ""; }, 1800);
	  }

	  function copySnapshot() {
	    var text = JSON.stringify(snapshot(), null, 2);
	    if (!navigator.clipboard || !navigator.clipboard.writeText) {
	      setActionStatus("Clipboard unavailable");
	      return;
	    }
	    navigator.clipboard.writeText(text).then(function() {
	      setActionStatus("JSON copied");
	    }, function() { setActionStatus("Copy failed"); });
	  }

	  function downloadSnapshot() {
	    var blob = new Blob([JSON.stringify(snapshot(), null, 2) + "\n"], { type: "application/json" });
	    var url = URL.createObjectURL(blob);
	    var link = document.createElement("a");
	    link.href = url;
	    link.download = "gosx-scene3d-bench.json";
	    link.click();
	    setTimeout(function() { URL.revokeObjectURL(url); }, 0);
	    setActionStatus("JSON downloaded");
	  }

	  function onEntries(entries: PerformanceEntry[]) {
	    var renderer = syncBackend();
	    // Do not attribute a failed WebGPU submission (or a classic fallback)
	    // to the requested GPU-driven workload.
	    if (!renderer || !renderer.mounted || (renderer.gpuDriven.requested && !renderer.gpuDriven.active)) return;
	    for (var i = 0; i < entries.length; i++) {
	      var entry = entries[i];
	      if (entry.name !== "scene3d-render" || entry.entryType !== "measure") continue;
	      push(entry.duration);
	      if (els.current) els.current.textContent = fmt(entry.duration);
	      lastSampleMs = performance.now();
	    }
	    // Clear consumed measures so the performance buffer doesn't grow.
	    if (typeof performance.clearMeasures === "function") {
	      performance.clearMeasures("scene3d-render");
	    }
	  }

	  function installObserver() {
	    if (typeof PerformanceObserver !== "function") {
	      console.warn("[bench3d] PerformanceObserver unavailable; overlay disabled");
	      return;
	    }
	    try {
	      perfObserver = new PerformanceObserver(function(list) { onEntries(list.getEntries()); });
	      perfObserver.observe({ entryTypes: ["measure"] });
	    } catch (err) {
	      console.warn("[bench3d] PerformanceObserver.observe failed:", err);
	    }
	  }

	  // detectGPU uses the renderer selected by the mounted Scene3D runtime.
	  // A separate WebGL probe is used only for an optional renderer label.
	  function detectGPU() {
	    var gpuEl = document.getElementById("bench3d-gpu");
	    var apiEl = document.getElementById("bench3d-api");
	    if (!gpuEl && !apiEl) return;

	    var apiStr = "starting";
	    var gpuStr = "unavailable";

	    // WebGL2 fallback — also the primary source of renderer info.
	    var canvas = document.createElement("canvas");
	    var gl2: WebGL2RenderingContext | null = null;
	    try { gl2 = canvas.getContext("webgl2"); } catch(e) {}
	    if (gl2) {
	      var dbg = gl2.getExtension("WEBGL_debug_renderer_info");
	      if (dbg) {
	        gpuStr = gl2.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "unknown";
	      } else {
	        gpuStr = gl2.getParameter(gl2.RENDERER) || "unknown";
	      }
	    } else {
	      // WebGL1 fallback.
	      var gl1: WebGLRenderingContext | null = null;
	      try { gl1 = canvas.getContext("webgl") || canvas.getContext("experimental-webgl") as WebGLRenderingContext | null; } catch(e) {}
	      if (gl1) {
	        var dbg1 = gl1.getExtension("WEBGL_debug_renderer_info");
	        if (dbg1) {
	          gpuStr = gl1.getParameter(dbg1.UNMASKED_RENDERER_WEBGL) || "unknown";
	        } else {
	          gpuStr = gl1.getParameter(gl1.RENDERER) || "unknown";
	        }
	      }
	    }

	    detectedGPU = gpuStr;
	    if (gpuEl) gpuEl.textContent = gpuStr;
	    syncBackend = function() {
	      var mount = document.querySelector(".scene3d-bench [data-gosx-scene3d-renderer]");
	      var overlay = document.getElementById("bench3d-overlay");
	      var mounted = !!mount && mount.getAttribute("data-gosx-scene3d-mounted") === "true";
	      var candidate = mount ? (mount.getAttribute("data-gosx-scene3d-renderer") || "starting") : "starting";
	      var nextBackend = mounted || candidate === "unsupported" ? candidate : "starting";
	      if (nextBackend !== selectedBackend) {
	        // A renderer fallback starts a different measurement population.
	        bufIdx = 0; bufCount = 0; lastSampleMs = 0;
	        [els.current, els.mean, els.p50, els.p95, els.max].forEach(function(el) { if (el) el.textContent = "—"; });
	        if (els.samples) els.samples.textContent = "0";
	      }
	      selectedBackend = nextBackend;
	      var fallback = mount ? (mount.getAttribute("data-gosx-scene3d-renderer-fallback") || null) : null;
	      var error = mount ? (mount.getAttribute("data-gosx-scene3d-webgpu-last-error") || null) : null;
	      var requested = !!overlay && overlay.getAttribute("data-workload") === "gpu-driven";
	      var active = mounted && selectedBackend === "webgpu" && mount!.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active") === "true";
	      var reason = mount ? ((selectedBackend !== "webgpu" && fallback) || mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-reason") || fallback) : null;
	      if (apiEl) apiEl.textContent = selectedBackend;
	      detectedGPU = selectedBackend === "webgpu" ? "adapter details unavailable" : gpuStr;
	      if (gpuEl) gpuEl.textContent = detectedGPU;
	      var status = document.getElementById("bench3d-render-status");
	      if (status) {
	        if (!mounted) status.textContent = candidate === "unsupported" ? "Renderer unavailable on this browser." : "Starting renderer…";
	        else if (requested && !active) status.textContent = "GPU-driven path unavailable" + (reason ? ": " + reason : "; waiting for GPU diagnostics") + ". Current renderer: " + selectedBackend + ".";
	        else if (fallback) status.textContent = "Renderer: " + selectedBackend + " · fallback: " + fallback;
	        else status.textContent = "Renderer: " + selectedBackend + (requested ? " · GPU-driven instancing active" : "");
	      }
	      return { mounted: mounted, fallback: fallback, error: error, gpuDriven: { requested: requested, active: active, reason: reason } };
	    };
	    syncBackend();
	  }

	  function markActiveWorkload() {
	    var overlay = document.getElementById("bench3d-overlay");
	    var active = overlay ? overlay.getAttribute("data-workload") : "mixed";
	    var links = document.querySelectorAll<HTMLAnchorElement>(".scene3d-bench__workloads a");
	    for (var i = 0; i < links.length; i++) {
	      var value = new URL(links[i].href, location.href).searchParams.get("workload") || "mixed";
	      if (value === active) links[i].setAttribute("aria-current", "page");
	      else links[i].removeAttribute("aria-current");
	    }
	  }

	  // restorePrevSnapshot reads the CPU submit snapshot (if any) that was
	  // saved to sessionStorage right before the operator clicked a workload
	  // link on a previous load of this page, and shows it as a labeled
	  // "prev workload" comparison row. It is never merged into the live
	  // ring buffer — only ever displayed as a separate, clearly-attributed
	  // snapshot, so switching workloads feels continuous without blending
	  // incomparable samples together.
	  function restorePrevSnapshot() {
	    if (!els.prevRow || !els.prevVal) return;
	    var raw;
	    try {
	      raw = sessionStorage.getItem(PREV_SNAPSHOT_KEY);
	    } catch (err) {
	      return; // storage disabled/denied — silently skip, this is a nicety.
	    }
	    if (!raw) return;
	    var prev: PrevSnapshot;
	    try {
	      prev = JSON.parse(raw);
	    } catch (err) {
	      return;
	    }
	    if (!prev || typeof prev.workload !== "string") return;
	    var overlay = document.getElementById("bench3d-overlay");
	    var active = overlay ? overlay.getAttribute("data-workload") : "";
	    if (prev.workload === active) return; // same workload — no comparison to show.
	    els.prevVal.textContent = prev.workload + " · p95 " + fmt(prev.p95) + " · max " + fmt(prev.max) +
	      " (" + prev.samples + " samples)";
	    els.prevRow.hidden = false;
	  }

	  // wireWorkloadNav saves this tab's current CPU submit snapshot to
	  // sessionStorage right before a workload link navigates away, so the
	  // next full page load can show it via restorePrevSnapshot. This is the
	  // only cross-reload state kept — the ring buffers themselves always
	  // start empty on a fresh load so stats are never blended across
	  // workloads.
	  function wireWorkloadNav() {
	    var links = document.querySelectorAll(".scene3d-bench__workloads a");
	    for (var i = 0; i < links.length; i++) {
	      links[i].addEventListener("click", function() {
	        var overlay = document.getElementById("bench3d-overlay");
	        var leaving = overlay ? overlay.getAttribute("data-workload") : "unknown";
	        var stats = computeStats();
	        var payload = {
	          workload: leaving,
	          p95: stats ? stats.p95 : null,
	          max: stats ? stats.max : null,
	          samples: bufCount,
	        };
	        try {
	          sessionStorage.setItem(PREV_SNAPSHOT_KEY, JSON.stringify(payload));
	        } catch (err) {
	          // storage disabled/denied/full — navigation proceeds regardless.
	        }
	      });
	    }
	  }

	  function wireGallery() {
	    var found = document.getElementById("bench3d-gallery") as GalleryPanel | null;
	    if (!found) return;
	    var panel: GalleryPanel = found;
	    // The gallery page renders these beside the panel.
	    var stage = document.querySelector<HTMLElement>(".scene3d-bench__scene")!;
	    var button = document.getElementById("bench3d-gallery-play") as HTMLButtonElement;
	    var status = document.getElementById("bench3d-gallery-status")!;
	    var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
	    var handle: GosxSceneHandle | undefined, playback: GosxPlayback | null | undefined;
	    var search = new URLSearchParams(location.search);
	    var reference = search.get("taa-reference");
	    var sampled = reference !== null && ["stress", "4x", "16x"].includes(reference);
	    var wirePan = search.get("taa-pan") === "on";

	    function sampleExhibits(time: number) {
	      if (!sampled) return;
	      var models = [{id: "reference-wing", layers: [{index: 0, time: time, weight: 1, loop: true}]}];
	      for (var i = 0; i < 5; i++) {
	        models.push({id: "reference-frond-" + i, layers: [{index: 0, time: time + i * .19, weight: 1, loop: true}]});
	      }
	      return handle!.applyClipFrame(models);
	    }

	    function state(name: string, message: string, label?: string) {
	      panel.dataset.state = name;
	      status.textContent = message;
	      if (label) button.textContent = label;
	      button.disabled = !["ready", "playing", "paused", "complete"].includes(name);
	    }

	    async function play() {
	      state("starting", "Starting the camera…");
	      try {
	        playback = await window.__gosx!.scene3d!.playTimeline(handle!, JSON.parse(panel.dataset.timeline!));
	        if (sampled) {
	          var active: GosxPlayback = playback;
	          var panMarked = false;
	          var tickExhibits = function() {
	            if (disposed || playback !== active) return;
	            if (!active.paused) {
	              if (wirePan && !panMarked && active.timeSeconds >= 18) {
	                performance.mark("gosx:gallery:pan");
	                panMarked = true;
	              }
	              sampleExhibits(active.timeSeconds);
	            }
	            requestAnimationFrame(tickExhibits);
	          };
	          tickExhibits();
	        }
	        performance.mark("gosx:gallery:start");
	        state("playing", "Desert to museum", "Pause camera");
	        var result = await playback.finished;
	        playback = null;
	        if (!result.finished) {
	          state("ready", "Camera move interrupted", "Play camera move");
	          return;
	        }
	        // Give the last camera update a draw opportunity before collection.
	        state("finishing", "Showing the final view…");
	        await new Promise<number>(function(resolve) { requestAnimationFrame(function() { requestAnimationFrame(resolve); }); });
	        performance.mark("gosx:gallery:complete");
	        state("complete", "Camera move complete", "Replay camera move");
	      } catch (error) {
	        playback = null;
	        state("ready", "Camera move failed. Try again.", "Play camera move");
	        console.error("Scene3D gallery playback failed", error);
	      }
	    }
	    button.addEventListener("click", function() {
	      if (!playback) {
	        void play();
	      } else if (playback.paused) {
	        playback.resume();
	        state("playing", "Desert to museum", "Pause camera");
	      } else {
	        playback.pause();
	        state("paused", "Camera paused", "Resume camera");
	      }
	    });

	    function reportUnavailable() {
	      if (stage.querySelector('[data-gosx-engine-unsupported], [data-gosx-scene3d-renderer="unsupported"]')) {
	        availability.disconnect();
	        state("error", stage.dataset.galleryResolution === "1080p" ? "Renderer unavailable. Try the responsive view." : "The museum needs WebGPU or WebGL2.");
	      }
	    }
	    var availability = new MutationObserver(reportUnavailable);
	    galleryObserver = availability;
	    availability.observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-gosx-scene3d-renderer"] });
	    reportUnavailable();

	    function mountReady(mount: GalleryMount | null) {
	      if (!mount || panel.dataset.state !== "loading") return;
	      var next = mount.__gosxScene3DHandle;
	      var stats = next && next.getFrameStats();
      if (!(stats && (stats.firstUsableFrameMs > 0 || stats.completeFrames > 0))) return;
	      availability.disconnect();
	      if (stats.failedResources > 0 || mount.dataset.gosxScene3dRenderGpu === "false") {
	        state("error", stats.failedResources > 0 ? "Some gallery resources failed to load" : "The gallery needs WebGPU or WebGL2");
	        return;
	      }
	      handle = next;
	      if (sampled) panel.sampleExhibits = sampleExhibits;
	      stage.dataset.galleryReady = "true";
	      state("ready", "Museum ready", reduceMotion.matches ? "Show interior" : "Play camera move");
	      if (!reduceMotion.matches) void play();
	    }
    stage.addEventListener("gosx:scene3d:first-usable-frame", function(event) { mountReady(event.target as GalleryMount); }, true);
    stage.addEventListener("gosx:scene3d:first-complete-frame", function(event) { mountReady(event.target as GalleryMount); }, true);
	    mountReady(stage.querySelector("[data-gosx-scene3d-mounted]"));
	  }

	  function dispose() {
	    if (disposed) return;
	    disposed = true;
	    if (rafID) cancelAnimationFrame(rafID);
	    if (overlayTimer) clearInterval(overlayTimer);
	    if (perfObserver) perfObserver.disconnect();
	    if (galleryObserver) galleryObserver.disconnect();
	    document.removeEventListener("gosx:navigate", dispose);
	  }

	  function boot() {
	    document.addEventListener("gosx:navigate", dispose, { once: true });
	    mountOverlay();
	    wireGallery();
	    installObserver();
	    detectGPU();
	    markActiveWorkload();
	    restorePrevSnapshot();
	    wireWorkloadNav();
	    rafID = requestAnimationFrame(sampleRAF);
	    overlayTimer = setInterval(updateOverlay, 250);
	  }

	  if (document.readyState === "loading") {
	    document.addEventListener("DOMContentLoaded", boot);
	  } else {
	    boot();
	  }
	})();
