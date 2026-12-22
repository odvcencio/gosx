// Water demo perf diagnostics overlay. Loaded only when ?diag=1.
//
// Reports the frame cost the BROWSER actually delivers, next to the cost the scene
// runtime thinks it is paying. Those two numbers disagreeing by 15x is what hid a
// GPU-bound water demo for a whole debugging session: the runtime measured the JS
// render call (command encoding, ~4ms) while the browser delivered 58ms frames,
// because on WebGPU the GPU executes asynchronously afterwards.
//
// Everything here is read-only observation plus the URL knobs. It changes no
// rendering behaviour of its own.
// Long Animation Frame entries are not in the DOM library yet.
interface LongAnimationFrameEntry extends PerformanceEntry {
  renderStart?: number;
  scripts?: { duration?: number }[];
}

(function () {
  "use strict";

  if (new URLSearchParams(location.search).get("diag") !== "1") return;

  // Diagnostics are explicitly requested, so keep the renderer's broad
  // per-frame proof surface live instead of waiting for the production
  // telemetry throttle. This is observation-only and scoped to ?diag=1.
  window.__gosx_scene3d_webgpu_telemetry = true;

  function ready(fn: () => void) {
    if (document.readyState !== "loading") fn();
    else document.addEventListener("DOMContentLoaded", fn);
  }

  ready(function () {
    var found = document.querySelector("[data-gosx-scene3d]");
    if (!found) return;
    var mount: Element = found;

    var box = document.createElement("div");
    box.setAttribute("data-water-diag", "true");
    box.style.cssText = [
      "position:fixed", "top:8px", "right:8px", "z-index:99999",
      "font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace",
      "background:rgba(8,10,14,0.92)", "color:#d8e2ef",
      "border:1px solid rgba(255,255,255,0.16)", "border-radius:6px",
      "padding:10px 12px", "min-width:270px", "pointer-events:auto",
      "box-shadow:0 6px 28px rgba(0,0,0,0.45)",
    ].join(";");
    document.body.appendChild(box);

    // Rolling frame-interval window: this is ground truth for delivered frame rate.
    var times: number[] = [];
    var last = 0;

    function pct(sorted: number[], p: number) {
      if (!sorted.length) return 0;
      var i = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
      return sorted[i];
    }

    function attr(name: string) {
      var v = mount.getAttribute("data-gosx-scene3d-" + name);
      return v === null ? "" : v;
    }

    function num(v: string) {
      var n = parseFloat(v);
      return isFinite(n) ? n : 0;
    }

    function row(label: string, value: string, warn: boolean) {
      var line = document.createElement("div");
      line.style.cssText = "display:flex;justify-content:space-between;gap:14px";
      var name = document.createElement("span");
      name.style.opacity = ".62";
      name.textContent = String(label);
      var result = document.createElement("span");
      result.style.color = warn ? "#ff8f6b" : "#e8f0fa";
      result.textContent = String(value);
      line.appendChild(name);
      line.appendChild(result);
      return line;
    }

    function block(text: string, cssText: string) {
      var element = document.createElement("div");
      element.style.cssText = cssText || "";
      element.textContent = String(text);
      return element;
    }

    function spacer() {
      return block("", "height:6px");
    }

    function replaceBox(children: HTMLElement[]) {
      while (box.firstChild) box.removeChild(box.firstChild);
      children.forEach(function (child) { box.appendChild(child); });
    }

    function paint() {
      var canvas = mount.querySelector("canvas");
      var backingMP = canvas ? (canvas.width * canvas.height) / 1e6 : 0;
      var sorted = times.slice().sort(function (a, b) { return a - b; });
      var med = pct(sorted, 50);
      var p95 = pct(sorted, 95);
      var fps = med > 0 ? 1000 / med : 0;

      // The scene runtime's own numbers, so the gap is visible side by side.
      var cpuMS = num(attr("quality-frame-cpu-ms"));
      var intervalMS = num(attr("quality-frame-interval-ms"));
      var reported = num(attr("quality-frame-ms"));

      var q = new URLSearchParams(location.search);
      var knobs = ["dpr", "res", "meshRes", "caustics", "reflection", "refraction", "causticsRes", "shadowRes", "maxPixels"]
        .filter(function (k) { return q.has(k); })
        .map(function (k) { return k + "=" + q.get(k); });

      var children = [
        block("WATER · PERF DIAG", "font-weight:600;margin-bottom:6px;letter-spacing:.04em"),
        row("fps (delivered)", fps.toFixed(1), fps < 50),
        row("frame median", med.toFixed(1) + " ms", med > 20),
        row("frame p95", p95.toFixed(1) + " ms", p95 > 33),
        spacer(),
        row("runtime says", reported.toFixed(1) + " ms", Math.abs(reported - med) > med * 0.4),
        row("· cpu encode", cpuMS.toFixed(1) + " ms", false),
        row("· interval", intervalMS.toFixed(1) + " ms", false),
        spacer(),
        row("backing", backingMP.toFixed(3) + " MP", backingMP > 0.5),
        row("dpr (device)", String(window.devicePixelRatio), false),
        row("dpr (scene)", attr("pixel-ratio") || "?", false),
        row("backend", attr("backend") || "?", false),
        row("adapter", attr("webgpu-adapter") || "-", false),
        row("quality tier", attr("quality-tier") || "?", attr("quality-tier") !== "full"),
        spacer(),
        row("water passes", attr("webgpu-water-selena-surface-passes") + " surface / " +
          attr("webgpu-water-caustic-passes") + " caustic", false),
        row("water verts", attr("webgpu-water-draw-vertices") || "-", false),
        // If the Selena surface pipeline fails validation the renderer silently falls back
        // to the built-in shader, which draws the FULL simulation-resolution mesh and reads
        // the heightfield from the storage buffer -- losing both optimisations at once and
        // still paying for the state-texture copy. Silent means unmeasurable, so say it.
        row("selena surface", (attr("webgpu-water-selena-surface-passes") || "0") + " passes",
          num(attr("webgpu-water-selena-surface-passes")) === 0),
        row("surface FALLBACK", (attr("webgpu-water-authored-surface-fallbacks") || "0") +
          (attr("webgpu-water-authored-surface-fallback-reason")
            ? " · " + attr("webgpu-water-authored-surface-fallback-reason").slice(0, 40)
            : ""),
          num(attr("webgpu-water-authored-surface-fallbacks")) > 0),
        row("mesh res (used)", attr("webgpu-water-surface-mesh-resolution") || "-",
          Boolean(q.get("meshRes")) && attr("webgpu-water-surface-mesh-resolution") !== q.get("meshRes")),
        row("duck RTT", (attr("webgpu-water-object-texture-mesh-passes") || "0") + " pass · " +
          (attr("webgpu-water-object-texture-mesh-draw-calls") || "0") + " draw", false),
        row("duck RTT size", (attr("webgpu-water-object-texture-width") || "0") + "x" +
          (attr("webgpu-water-object-texture-height") || "0"), false),
        row("retained cadence", "1 / " + (attr("webgpu-water-expensive-pass-cadence") || "1") + " frames", false),
        row("duck Selena", (attr("webgpu-water-object-texture-selena-draw-calls") || "0") + " draw", false),
        row("duck RTT fallback", attr("webgpu-water-object-texture-fallback-passes") || "0",
          num(attr("webgpu-water-object-texture-fallback-passes")) > 0),
        row("compute", attr("webgpu-water-compute-dispatches") + " dispatch", false),
        // M5/M6 (water-parity-campaign): at-rest gating retains the last
        // rendered sim/normal/state-copy/caustics textures once the
        // heightfield settles instead of recomputing a steady state every
        // frame, and the uniform-upload dedup skips the GPU writeBuffer call
        // when nothing but the volatile time/frameIndex header changed.
        row("water at rest", (Number(attr("webgpu-water-at-rest-systems")) > 0 ? "yes" : "no") +
          " · " + (attr("webgpu-water-rest-substeps-skipped") || "0") + " substeps skipped", false),
        row("uniform uploads", (attr("webgpu-water-uniform-uploads") || "0") + " sent / " +
          (attr("webgpu-water-uniform-uploads-skipped") || "0") + " skipped", false),
        spacer(),
        row("canvas", lastW + "x" + lastH, false),
        row("resizes/sec", String(resizeWindow.length), resizeWindow.length > 0),
        row("resizes total", String(resizeCount), resizeCount > 3),
        row("LoAF worst", loaf.maxMS.toFixed(0) + " ms", loaf.maxMS > 30),
        row("· script", loaf.scriptMS.toFixed(0) + " ms", false),
        row("· render", loaf.renderMS.toFixed(0) + " ms", false),
        spacer(),
        row("GPU work", attr("webgpu-gpu-ms")
          ? attr("webgpu-gpu-ms") + " ms"
          : (attr("webgpu-gpu-timing") === "timer-unavailable"
            ? "active · timer unavailable"
            : (attr("webgpu-gpu-timing") || "unavailable")), num(attr("webgpu-gpu-ms")) > 20),
        block(knobs.length ? knobs.join(" · ") : "stock settings",
          "margin-top:7px;padding-top:6px;border-top:1px solid rgba(255,255,255,.12);opacity:" +
          (knobs.length ? ".7" : ".5")),
      ];
      replaceBox(children);
    }

    // Canvas-size churn. This overlay was written while chasing a stall where
    // toggling every expensive water knob (caustics/reflection/refraction/mesh
    // vertices) moved the frame rate by nothing, which meant the cost was not a
    // workload — it was a per-frame swapchain reconfiguration
    // (GPUCanvasContext.configure(), tens of milliseconds on a Metal drawable
    // no matter how little you ask it to draw). That root cause is fixed:
    // configureWebGPUCanvas (16a-scene-webgpu.js) now dirty-checks
    // width/height/format/alphaMode/colorSpace/toneMapping/device against a
    // remembered surface key and skips a redundant configure() (M6,
    // water-parity-campaign audit; see also commit "optimize(webgpu): skip
    // redundant WebGPU canvas surface reconfiguration"). This "resizes/sec"
    // counter is KEPT as a regression guard for the harder residual case that
    // fix does NOT cover on its own: a canvas whose backing store and CSS box
    // disagree by a rounding step at fractional DPR can still make
    // canvas.width/height themselves genuinely oscillate frame to frame, which
    // would defeat the dirty check (the key legitimately changes every frame).
    // If resizes/sec is anything but 0, that residual bug is present; nothing
    // observed here has diagnosed it (deeper engine surgery than this
    // audit/JS-side dedup pass -- documenting, not fixing).
    var lastW = 0, lastH = 0, resizeCount = 0, resizeWindow: number[] = [];
    function sampleCanvasSize(now: number) {
      var c = mount.querySelector("canvas");
      if (!c) return;
      if (c.width !== lastW || c.height !== lastH) {
        if (lastW !== 0) { resizeCount += 1; resizeWindow.push(now); }
        lastW = c.width; lastH = c.height;
      }
      while (resizeWindow.length && now - resizeWindow[0] > 1000) resizeWindow.shift();
    }

    // Long Animation Frames: splits a slow frame into script vs render vs the rest, so
    // a stall inside the browser's own pipeline is distinguishable from our JS.
    var loaf = { count: 0, maxMS: 0, scriptMS: 0, renderMS: 0 };
    var loafObserver: PerformanceObserver | null = null;
    var disposed = false;
    var rafID = 0;
    var paintInterval: ReturnType<typeof setInterval> | undefined;
    try {
      loafObserver = new PerformanceObserver(function (list) {
        (list.getEntries() as LongAnimationFrameEntry[]).forEach(function (e) {
          loaf.count += 1;
          loaf.maxMS = Math.max(loaf.maxMS, e.duration || 0);
          loaf.renderMS = Math.max(loaf.renderMS, e.renderStart ? (e.startTime + e.duration) - e.renderStart : 0);
          (e.scripts || []).forEach(function (sc) {
            loaf.scriptMS = Math.max(loaf.scriptMS, sc.duration || 0);
          });
        });
      });
      loafObserver.observe({ type: "long-animation-frame", buffered: true });
    } catch (_) {}

    function tick(now: number) {
      if (disposed) return;
      if (last > 0) {
        times.push(now - last);
        if (times.length > 180) times.shift();
      }
      last = now;
      sampleCanvasSize(now);
      rafID = requestAnimationFrame(tick);
    }
    rafID = requestAnimationFrame(tick);
    paintInterval = setInterval(paint, 500);
    paint();

    // One-shot copyable summary for pasting back.
    var waterReport = function () {
      var canvas = mount.querySelector("canvas");
      var sorted = times.slice().sort(function (a, b) { return a - b; });
      var med = pct(sorted, 50);
      var out = {
        url: location.search || "(stock)",
        fps: med > 0 ? +(1000 / med).toFixed(1) : 0,
        frameMedianMS: +med.toFixed(1),
        frameP95MS: +pct(sorted, 95).toFixed(1),
        backingMP: canvas ? +((canvas.width * canvas.height) / 1e6).toFixed(3) : 0,
        devicePixelRatio: window.devicePixelRatio,
        scenePixelRatio: attr("pixel-ratio"),
        runtimeFrameMS: num(attr("quality-frame-ms")),
        cpuEncodeMS: num(attr("quality-frame-cpu-ms")),
        intervalMS: num(attr("quality-frame-interval-ms")),
        qualityTier: attr("quality-tier"),
        backend: attr("backend"),
        adapter: attr("webgpu-adapter"),
        surfacePasses: attr("webgpu-water-selena-surface-passes"),
        causticPasses: attr("webgpu-water-caustic-passes"),
        drawVertices: attr("webgpu-water-draw-vertices"),
        meshResRequested: new URLSearchParams(location.search).get("meshRes") || "(= sim)",
        // The EFFECTIVE value. These two disagreeing means the prop was dropped on the
        // way to the renderer -- a silent no-op knob, which already happened once.
        meshResUsed: attr("webgpu-water-surface-mesh-resolution"),
        selenaSurfacePasses: attr("webgpu-water-selena-surface-passes"),
        surfaceFallbacks: attr("webgpu-water-authored-surface-fallbacks"),
        surfaceFallbackReason: attr("webgpu-water-authored-surface-fallback-reason"),
        surfaceAboveVertices: attr("webgpu-water-surface-above-draw-vertices"),
        objectTexturePasses: attr("webgpu-water-object-texture-mesh-passes"),
        objectTextureDrawCalls: attr("webgpu-water-object-texture-mesh-draw-calls"),
        objectTextureSelenaDrawCalls: attr("webgpu-water-object-texture-selena-draw-calls"),
        objectTextureFallbackPasses: attr("webgpu-water-object-texture-fallback-passes"),
        objectTextureSize: (attr("webgpu-water-object-texture-width") || "0") + "x" + (attr("webgpu-water-object-texture-height") || "0"),
        expensivePassCadence: num(attr("webgpu-water-expensive-pass-cadence")) || 1,
        computeDispatches: attr("webgpu-water-compute-dispatches"),
        canvas: lastW + "x" + lastH,
        resizesPerSec: resizeWindow.length,
        resizesTotal: resizeCount,
        loafWorstMS: +loaf.maxMS.toFixed(0),
        loafScriptMS: +loaf.scriptMS.toFixed(0),
        loafRenderMS: +loaf.renderMS.toFixed(0),
        gpuWorkMS: num(attr("webgpu-gpu-ms")),
      };
      console.log(JSON.stringify(out, null, 1));
      return out;
    };
    window.waterDiagReport = waterReport;

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (rafID) cancelAnimationFrame(rafID);
      if (paintInterval) clearInterval(paintInterval);
      if (loafObserver) loafObserver.disconnect();
      if (window.waterDiagReport === waterReport) delete window.waterDiagReport;
      delete window.__gosx_scene3d_webgpu_telemetry;
      if (box.parentNode) box.parentNode.removeChild(box);
      document.removeEventListener("gosx:navigate", dispose);
    }
    document.addEventListener("gosx:navigate", dispose, { once: true });
  });
})();
