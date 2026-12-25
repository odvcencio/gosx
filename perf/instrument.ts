type PerfPhase = "warm" | "cold";
type PerfMeasure = {name: string; duration: number; startTime: number};
type PerfInterval = {duration: number; startTime: number; phase: PerfPhase};
type PerfAttribute = {mount: number; name: string; value: string | null; numericValue: number; startTime: number; phase: PerfPhase};
type PerfTelemetry = {type: string; detail: unknown; startTime: number; phase: PerfPhase};
type PerfFirstFrame = {afterNavigationMs: number; rendererElapsedMs: number; failedResources: number};
type PerfDeviceLoss = {count: number; afterNavigationMs: number};
interface PerfState {
  ready: boolean; firstFrame: boolean;
  dispatchLog: {island: string; handler: string; ms: number; patches: number}[];
  hydrationLog: {id: string; ms: number}[];
  hubMessageCount: number; hubMessageBytes: number; hubSendCount: number; frameCount: number;
  longTasks: PerfMeasure[];
  largestContentfulPaint: number; cumulativeLayoutShift: number; firstInputDelay: number;
  signalWrites: number; signalReads: number;
  availability: {lcp: boolean; cls: boolean; fid: boolean; longTasks: boolean; sceneFrames: boolean};
  wasHidden: boolean; coldFrameCount: number; sceneStartedAt: number; warmAt: number;
  sceneRenderMeasures: PerfMeasure[]; presentedFrameIntervals: PerfInterval[];
  sceneAttributeSamples: PerfAttribute[]; sceneTelemetryEvents: PerfTelemetry[];
  flushObservers?: () => void;
}
interface Window {
  __gosx_perf: PerfState;
  __gosx_runtime_ready?: Function;
  __gosx_scene3d_perf: boolean;
  __gosx_scene3d_webgpu_pass_timing: boolean;
  __gosx_perf_scene_snapshot: () => unknown;
  __gosx_perf_webgl_info: () => unknown;
}
interface HTMLCanvasElement { __gosx_scene_tier?: string }
interface PerfBrowserEntry extends PerformanceEntry {
  hadRecentInput: boolean; value: number; processingStart: number;
}

// GoSX Performance Instrumentation — injected by gosx perf via CDP
// Page.addScriptToEvaluateOnNewDocument. Runs BEFORE the page's own
// scripts on every navigation.
//
// Because this script runs first, the GoSX runtime globals don't exist
// yet. We use Object.defineProperty traps to intercept assignments and
// wrap them with performance marks at assignment time.

(function() {
  "use strict";

  var perf: PerfState = window.__gosx_perf = {
    ready: false,
    firstFrame: false,
    dispatchLog: [],
    hydrationLog: [],
    hubMessageCount: 0,
    hubMessageBytes: 0,
    hubSendCount: 0,
    frameCount: 0,
    longTasks: [],        // {name, duration, startTime}
    largestContentfulPaint: 0,
    cumulativeLayoutShift: 0,
    firstInputDelay: 0,
    signalWrites: 0,
    signalReads: 0,
    availability: {lcp: false, cls: false, fid: false, longTasks: false, sceneFrames: false},
    wasHidden: document.visibilityState === "hidden",

    // Browser animation-frame cadence and Scene3D telemetry are sampled
    // independently from scene3d-render. The latter is CPU submission work,
    // not evidence that a frame was presented by the compositor.
    coldFrameCount: 30,
    sceneStartedAt: 0,
    warmAt: 0,
    sceneRenderMeasures: [],     // {name, startTime, duration}
    presentedFrameIntervals: [], // {duration, startTime, phase}
    sceneAttributeSamples: [],   // {mount, name, value, numericValue, startTime, phase}
    sceneTelemetryEvents: []     // {type, detail, startTime, phase}
  };

  document.addEventListener("visibilitychange", function() {
    if (document.visibilityState === "hidden") perf.wasHidden = true;
  });

  function _supportsEntry(type: string) {
    return typeof PerformanceObserver === "function" &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.indexOf(type) !== -1;
  }

  var _observers: {observer: PerformanceObserver; consume: (entries: PerfBrowserEntry[]) => void}[] = [];
  function _observe(type: string, consume: (entries: PerfBrowserEntry[]) => void) {
    var observer = new PerformanceObserver(function(list) { consume(list.getEntries() as PerfBrowserEntry[]); });
    observer.observe({type: type, buffered: true});
    _observers.push({observer: observer, consume: consume});
  }
  // Observer callbacks can still be queued when CDP asks for a snapshot.
  // Drain pending entries before reading counters or claiming a measured zero.
  perf.flushObservers = function() {
    for (var i = 0; i < _observers.length; i++) {
      var pending = _observers[i].observer.takeRecords();
      if (pending.length) _observers[i].consume(pending as PerfBrowserEntry[]);
    }
  };

  // --- 1. Bridge gosx:ready CustomEvent → performance mark ---
  document.addEventListener("gosx:ready", function() {
    performance.mark("gosx:ready");
  }, { once: true });

  // --- 2. Enable Scene3D frame instrumentation ---
  window.__gosx_scene3d_perf = true;
  window.__gosx_scene3d_webgpu_pass_timing = true;

  // --- 3. Observe scene frames + detect first frame ---
  try {
    _observe("measure", function(entries) {
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry.name === "scene3d-render") {
          perf.availability.sceneFrames = true;
          perf.frameCount++;
          // Pages can clear consumed entries after their own observer runs.
          _boundedPush(perf.sceneRenderMeasures, {name: entry.name, startTime: entry.startTime, duration: entry.duration});
          if (!perf.firstFrame) {
            perf.firstFrame = true;
            perf.sceneStartedAt = entry.startTime;
            performance.mark("gosx:scene:first-frame");
          }
        }
      }
    });
    perf.availability.sceneFrames = _supportsEntry("measure");
  } catch (_e) {}

  // --- 3a. Browser animation-frame cadence ---
  // requestAnimationFrame timestamps describe display-opportunity cadence.
  // They do not prove compositor presentation, so the Go report retains this
  // source label and reports estimated missed-vsyncs rather than "GPU frames".
  var _lastAnimationFrameAt = 0;
  var _sampleLimit = 8192;
  function _phaseAt(at: number): PerfPhase {
    return perf.warmAt > 0 && at >= perf.warmAt ? "warm" : "cold";
  }
  function _boundedPush<T>(target: T[], value: T) {
    target.push(value);
    if (target.length > _sampleLimit) {
      // Compact in batches to avoid an O(n) shift on every renderer update
      // after the buffer fills.
      target.splice(0, Math.floor(_sampleLimit / 2));
    }
  }
  function _sampleAnimationFrame(at: number) {
    if (document.visibilityState !== "hidden") {
      if (_lastAnimationFrameAt > 0 && at > _lastAnimationFrameAt) {
        _boundedPush(perf.presentedFrameIntervals, {
          duration: at - _lastAnimationFrameAt,
          startTime: _lastAnimationFrameAt,
          phase: _phaseAt(at)
        });
        if (perf.sceneStartedAt > 0 && perf.warmAt === 0) {
          var sceneFrameIntervals = 0;
          for (var i = perf.presentedFrameIntervals.length - 1; i >= 0; i--) {
            if (perf.presentedFrameIntervals[i].startTime < perf.sceneStartedAt) break;
            sceneFrameIntervals++;
          }
          if (sceneFrameIntervals >= perf.coldFrameCount) perf.warmAt = at;
        }
      }
      _lastAnimationFrameAt = at;
    } else {
      // Do not turn time spent in a background tab into a fake hitch.
      _lastAnimationFrameAt = 0;
    }
    requestAnimationFrame(_sampleAnimationFrame);
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(_sampleAnimationFrame);
  }

  // --- 3b. Stable Scene3D mount telemetry ---
  // Renderer backends publish diagnostics as data-gosx-scene3d-* mount
  // attributes. Sample timing and lifecycle counters as they change, while
  // keeping a complete latest-value snapshot for debugging.
  function _sceneMounts() {
    return document.querySelectorAll(
      "[data-gosx-scene3d-mounted], [data-gosx-scene3d-renderer], [data-gosx-scene3d-ready]"
    );
  }
  function _sceneMountIndex(node: Element) {
    var mounts = _sceneMounts();
    for (var i = 0; i < mounts.length; i++) {
      if (mounts[i] === node) return i;
    }
    return -1;
  }
  function _isSampledSceneAttribute(name: string, value: string | null) {
    if (name.indexOf("data-gosx-scene3d-") !== 0) return false;
    var numeric = Number(value);
    if (!Number.isFinite(numeric)) return false;
    return /(?:gpu|cpu-ms|planner|bundle|pipeline|shader|compile|warmup|cache|upload|alloc|retir|rebuild|fallback|draw|dispatch|pass|bytes|entries|miss|hit)/.test(name);
  }
  function _recordSceneAttribute(node: Element, name: string) {
    if (!node || node.nodeType !== 1 || !_isSampledSceneAttribute(name, node.getAttribute(name))) {
      return;
    }
    var value = node.getAttribute(name);
    var at = performance.now();
    _boundedPush(perf.sceneAttributeSamples, {
      mount: _sceneMountIndex(node),
      name: name,
      value: value,
      numericValue: Number(value),
      startTime: at,
      phase: _phaseAt(at)
    });
  }
  try {
    var sceneAttributeObserver = new MutationObserver(function(records) {
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (record.type === "attributes") {
          _recordSceneAttribute(record.target as Element, record.attributeName || "");
        }
      }
    });
    sceneAttributeObserver.observe(document, {
      attributes: true,
      childList: true,
      subtree: true
    });
  } catch (_e) {}

  // Backends may emit structured telemetry events in addition to attributes.
  // Keep this deliberately generic and bounded so future pass/water metrics
  // can be consumed without changing the injected profiler.
  function _recordSceneTelemetryEvent(event: Event) {
    var at = performance.now();
    var detail: unknown = null;
    try {
      detail = JSON.parse(JSON.stringify((event as CustomEvent).detail == null ? null : (event as CustomEvent).detail));
    } catch (_e) {
      detail = null;
    }
    _boundedPush(perf.sceneTelemetryEvents, {
      type: event.type,
      detail: detail,
      startTime: at,
      phase: _phaseAt(at)
    });
  }
  document.addEventListener("gosx:scene3d:telemetry", _recordSceneTelemetryEvent);
  document.addEventListener("gosx:scene3d:perf", _recordSceneTelemetryEvent);

  // Keep the first settled frame per mount for this navigation, across
  // renderer recovery and later frame timing samples.
  var _firstCompleteFrames = new WeakMap<EventTarget, PerfFirstFrame>();
  document.addEventListener("gosx:scene3d:first-complete-frame", function(event) {
    var mount = event.target as Element;
    var detail = (event as CustomEvent).detail;
    if (!mount || mount.nodeType !== 1 || _firstCompleteFrames.has(mount) || !detail ||
        !Number.isFinite(detail.firstCompleteFrameMs) || detail.firstCompleteFrameMs <= 0 ||
        !Number.isSafeInteger(detail.failedResources) || detail.failedResources < 0) return;
    _firstCompleteFrames.set(mount, {
      afterNavigationMs: performance.now(),
      rendererElapsedMs: detail.firstCompleteFrameMs,
      failedResources: detail.failedResources
    });
  }, true); // Scene3D dispatches on the mount without bubbling.

  // Count the WebGPU devices a mount loses. When the next renderer is WebGPU
  // again, the mount's attributes stop naming the loss after a few frames.
  var _deviceLosses = new WeakMap<EventTarget, PerfDeviceLoss>();
  document.addEventListener("gosx:scene3d:graphics-reset", function(event) {
    var mount = event.target as Element;
    var detail = (event as CustomEvent).detail;
    if (!mount || mount.nodeType !== 1 || !detail || detail.phase !== "lost" || detail.reason !== "webgpu-device-lost") return;
    var loss = _deviceLosses.get(mount);
    if (loss) loss.count++;
    else _deviceLosses.set(mount, {count: 1, afterNavigationMs: performance.now()});
  }, true);

  window.__gosx_perf_scene_snapshot = function() {
    var mounts = _sceneMounts();
    var mountSnapshots = [];
    for (var i = 0; i < mounts.length; i++) {
      var mount = mounts[i];
      var attributes: Record<string, string> = {};
      for (var j = 0; j < mount.attributes.length; j++) {
        var attr = mount.attributes[j];
        if (attr.name.indexOf("data-gosx-scene3d-") === 0) {
          attributes[attr.name] = attr.value;
        }
      }
      var canvas = mount.querySelector<HTMLCanvasElement>("canvas[data-gosx-scene3d-canvas], canvas");
      var canvasSnapshot = null;
      if (canvas) {
        var rect = null;
        try { rect = canvas.getBoundingClientRect(); } catch (_e) {}
        canvasSnapshot = {
          width: Number(canvas.width) || 0,
          height: Number(canvas.height) || 0,
          cssWidth: rect ? Number(rect.width) || 0 : Number(canvas.clientWidth) || 0,
          cssHeight: rect ? Number(rect.height) || 0 : Number(canvas.clientHeight) || 0
        };
      }
      mountSnapshots.push({
        index: i,
        id: mount.id || "",
        attributes: attributes,
        canvas: canvasSnapshot,
        firstCompleteFrame: _firstCompleteFrames.get(mount),
        deviceLoss: _deviceLosses.get(mount)
      });
    }
    return {
      available: mountSnapshots.length > 0,
      rafAvailable: typeof requestAnimationFrame === "function",
      visibilityState: document.visibilityState || "",
      coldFrameCount: perf.coldFrameCount,
      sceneStartedAt: perf.sceneStartedAt,
      warmAt: perf.warmAt,
      capturedAt: performance.now(),
      devicePixelRatio: Number(window.devicePixelRatio) || 0,
      presentedFrameIntervals: perf.presentedFrameIntervals.slice(),
      attributeSamples: perf.sceneAttributeSamples.slice(),
      telemetryEvents: perf.sceneTelemetryEvents.slice(),
      mounts: mountSnapshots
    };
  };

  // --- 3c. Long task observer (tasks > 50ms that block main thread) ---
  // This is the single most valuable signal for scroll jank diagnosis:
  // any main-thread task > 50ms will cause dropped frames during scroll.
  try {
    _observe("longtask", function(entries) {
      perf.availability.longTasks = true;
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        perf.longTasks.push({
          name: e.name || "unknown",
          duration: e.duration,
          startTime: e.startTime
        });
      }
    });
    perf.availability.longTasks = _supportsEntry("longtask");
  } catch (_e) {}

  // --- 3d. Core Web Vitals: Largest Contentful Paint ---
  try {
    _observe("largest-contentful-paint", function(entries) {
      // LCP can update multiple times; use the latest entry.
      var last = entries[entries.length - 1];
      if (last) perf.availability.lcp = true;
      if (last && last.startTime > perf.largestContentfulPaint) {
        perf.largestContentfulPaint = last.startTime;
      }
    });
  } catch (_e) {}

  // --- 3e. Core Web Vitals: Cumulative Layout Shift ---
  // CLS is the largest session-window sum, not the sum of every shift: a
  // new session starts after a 1s gap between shifts or once the current
  // session spans 5s. Shifts from separate sessions never add together.
  var _clsSessionStart = 0;
  var _clsSessionValue = 0;
  var _clsLastShiftTime = -1;
  var _clsMaxSessionValue = 0;
  try {
    _observe("layout-shift", function(entries) {
      perf.availability.cls = true;
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        // Ignore shifts triggered by user input
        if (e.hadRecentInput) continue;
        if (_clsLastShiftTime >= 0 && (e.startTime - _clsLastShiftTime >= 1000 || e.startTime - _clsSessionStart >= 5000)) {
          _clsSessionValue = 0;
          _clsSessionStart = e.startTime;
        }
        if (_clsSessionValue === 0) _clsSessionStart = e.startTime;
        _clsSessionValue += e.value;
        _clsLastShiftTime = e.startTime;
        if (_clsSessionValue > _clsMaxSessionValue) _clsMaxSessionValue = _clsSessionValue;
      }
      perf.cumulativeLayoutShift = _clsMaxSessionValue;
    });
    perf.availability.cls = _supportsEntry("layout-shift");
  } catch (_e) {}

  // --- 3f. Core Web Vitals: First Input Delay ---
  try {
    _observe("first-input", function(entries) {
      if (entries.length > 0 && perf.firstInputDelay === 0) {
        perf.availability.fid = true;
        var first = entries[0];
        perf.firstInputDelay = first.processingStart - first.startTime;
      }
    });
  } catch (_e) {}

  // --- 4. Trap __gosx_runtime_ready assignment ---
  // The bootstrap JS assigns this as a function. The WASM bridge later
  // calls it. We intercept via a property trap so we can wrap it at
  // assignment time, before it's invoked.
  var _readyWrappers = new WeakMap<Function, Function>();
  function _wrapReadyHandler(handler: Function | undefined): Function | undefined {
    if (typeof handler !== "function") return handler;
    if (_readyWrappers.has(handler)) return _readyWrappers.get(handler);
    // A bootstrap may capture this wrapper as its prior handler. Keep that
    // handler fixed when a later bootstrap installs its own chained callback.
    var wrapped = function(this: unknown) {
      var result = handler.apply(this, arguments);
      _wrapWasmExports();
      if (!perf.ready) {
        perf.ready = true;
        performance.mark("gosx:perf:ready");
      }
      return result;
    };
    _readyWrappers.set(handler, wrapped);
    _readyWrappers.set(wrapped, wrapped);
    return wrapped;
  }
  var _capturedReadyHandler = _wrapReadyHandler(window.__gosx_runtime_ready);
  Object.defineProperty(window, "__gosx_runtime_ready", {
    set: function(fn: Function) { _capturedReadyHandler = _wrapReadyHandler(fn); },
    get: function() { return _capturedReadyHandler; },
    configurable: true
  });

  // --- 5. Trap __gosx_hydrate assignment ---
  // The WASM bridge sets this via js.Global().Set() before calling
  // __gosx_runtime_ready. But just in case the order varies, we also
  // trap the assignment so wrapping happens regardless of timing.
  var _origHydrate: Function | null = null;
  var _hydrateWrapped = false;
  Object.defineProperty(window, "__gosx_hydrate", {
    set: function(fn: Function) { _origHydrate = fn; _hydrateWrapped = false; },
    get: function() {
      if (!_origHydrate) return undefined;
      if (_hydrateWrapped) return _origHydrate;
      // Return instrumented version
      return function(this: unknown, islandID: string) {
        var startMark = "gosx:island:hydrate:start:" + islandID;
        var endMark = "gosx:island:hydrate:end:" + islandID;
        var measureName = "gosx:island:hydrate:" + islandID;
        performance.mark(startMark);
        var result = _origHydrate!.apply(this, arguments);
        performance.mark(endMark);
        var m = performance.measure(measureName, startMark, endMark);
        perf.hydrationLog.push({ id: String(islandID), ms: m.duration });
        return result;
      };
    },
    configurable: true
  });

  // --- 6. Trap __gosx_action assignment ---
  var _origAction: Function | null = null;
  Object.defineProperty(window, "__gosx_action", {
    set: function(fn: Function) { _origAction = fn; },
    get: function() {
      if (!_origAction) return undefined;
      return function(this: unknown, islandID: string, handlerName: string, eventData: string) {
        var startMark = "gosx:dispatch:start:" + islandID + ":" + handlerName;
        var endMark = "gosx:dispatch:end:" + islandID + ":" + handlerName;
        var measureName = "gosx:dispatch:" + islandID + ":" + handlerName;
        performance.mark(startMark);
        var result = _origAction!.apply(this, arguments);
        performance.mark(endMark);
        var m = performance.measure(measureName, startMark, endMark);
        var patchCount = 0;
        try { patchCount = JSON.parse(result).length; } catch (_e) {}
        perf.dispatchLog.push({
          island: String(islandID),
          handler: String(handlerName),
          ms: m.duration,
          patches: patchCount
        });
        return result;
      };
    },
    configurable: true
  });

  // --- 7. Trap __gosx_hydrate_engine assignment ---
  var _origHydrateEngine: Function | null = null;
  Object.defineProperty(window, "__gosx_hydrate_engine", {
    set: function(fn: Function) { _origHydrateEngine = fn; },
    get: function() {
      if (!_origHydrateEngine) return undefined;
      return function(this: unknown, engineName: string) {
        var startMark = "gosx:engine:mount:start:" + engineName;
        var endMark = "gosx:engine:mount:end:" + engineName;
        var measureName = "gosx:engine:mount:" + engineName;
        performance.mark(startMark);
        var result = _origHydrateEngine!.apply(this, arguments);
        performance.mark(endMark);
        performance.measure(measureName, startMark, endMark);
        return result;
      };
    },
    configurable: true
  });

  // Fallback: if __gosx_runtime_ready was never trapped (older bootstrap),
  // try to wrap exports directly if they exist.
  function _wrapWasmExports() {
    // No-op — wrapping happens via the property traps above. This function
    // exists as a hook point for the __gosx_runtime_ready getter.
  }

  // --- 8. Hub message instrumentation ---
  var origOnMessageDesc = Object.getOwnPropertyDescriptor(
    WebSocket.prototype, "onmessage"
  );
  if (origOnMessageDesc && origOnMessageDesc.set) {
    Object.defineProperty(WebSocket.prototype, "onmessage", {
      set: function(this: WebSocket, handler: ((this: WebSocket, event: MessageEvent) => void) | null) {
        if (typeof handler !== "function") {
          origOnMessageDesc!.set!.call(this, handler);
          return;
        }
        var ws = this;
        var wrapped = function(evt: MessageEvent) {
          performance.mark("gosx:hub:message:start");
          handler.call(ws, evt);
          performance.mark("gosx:hub:message:end");
          performance.measure("gosx:hub:message",
            "gosx:hub:message:start", "gosx:hub:message:end");
          perf.hubMessageCount++;
          if (evt && evt.data) {
            perf.hubMessageBytes += (typeof evt.data === "string" ? evt.data.length : (evt.data.byteLength || 0));
          }
        };
        origOnMessageDesc!.set!.call(this, wrapped);
      },
      get: function() {
        return origOnMessageDesc!.get!.call(this);
      },
      configurable: true
    });
  }

  // --- 9. Hub send instrumentation ---
  var origSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function(data) {
    performance.mark("gosx:hub:send:start");
    var result = origSend.call(this, data);
    performance.mark("gosx:hub:send:end");
    performance.measure("gosx:hub:send",
      "gosx:hub:send:start", "gosx:hub:send:end");
    perf.hubSendCount++;
    return result;
  };

  // --- 10. Signal throughput counters ---
  // Wrap the shared signal setter/getter to count per-dispatch signal
  // operations. This helps diagnose whether a slow dispatch is signal-
  // bound (too many writes) or reconcile-bound (too many DOM diffs).
  var _origSet: Function | null = null;
  Object.defineProperty(window, "__gosx_set_shared_signal", {
    set: function(fn: Function) { _origSet = fn; },
    get: function() {
      if (!_origSet) return undefined;
      return function(this: unknown, name: string, valueJSON: string) {
        perf.signalWrites++;
        return _origSet!.apply(this, arguments);
      };
    },
    configurable: true
  });

  var _origGet: Function | null = null;
  Object.defineProperty(window, "__gosx_get_shared_signal", {
    set: function(fn: Function) { _origGet = fn; },
    get: function() {
      if (!_origGet) return undefined;
      return function(this: unknown, name: string) {
        perf.signalReads++;
        return _origGet!.apply(this, arguments);
      };
    },
    configurable: true
  });

  // --- 11. GPU context introspection (WebGPU + WebGL2 + WebGL1) ---
  // Reports which GPU tier the engine is actually using and what the
  // browser supports, so the report can flag when a better tier is
  // available but unused.
  window.__gosx_perf_webgl_info = function() {
    // Browser-level capability detection — what the browser can provide,
    // independent of what any canvas selected.
    var caps = {
      webgpuAvailable: typeof navigator !== "undefined" && !!navigator.gpu,
      webgl2Available: false,
      webgl1Available: false
    };
    try {
      var probe = document.createElement("canvas");
      caps.webgl2Available = !!probe.getContext("webgl2");
    } catch (_e) {}
    try {
      var probe2 = document.createElement("canvas");
      caps.webgl1Available = !!(probe2.getContext("webgl") || probe2.getContext("experimental-webgl"));
    } catch (_e) {}

    // Find the engine's canvas. Try known mount attributes first.
    var canvases = document.querySelectorAll("canvas");
    for (var i = 0; i < canvases.length; i++) {
      var c = canvases[i];

      // Engine-provided tier hint (preferred — doesn't alter context type).
      var hint = c.__gosx_scene_tier || c.getAttribute("data-gosx-scene-tier") || null;
      if (hint === "webgpu") {
        return {
          tier: "webgpu",
          version: "WebGPU",
          vendor: "",
          renderer: "(WebGPU canvas — details not available via DOM)",
          maxTextureSize: 0,
          caps: caps
        };
      }

      // No hint — try reading existing WebGL context. getContext with the
      // same type returns the existing context. Using a DIFFERENT type on
      // a canvas that already has a context returns null without disturbing
      // the existing context.
      var ctx: WebGLRenderingContext | WebGL2RenderingContext | null = null;
      var contextType = "";
      try {
        ctx = c.getContext("webgl2");
        if (ctx) contextType = "webgl2";
      } catch (_e) {}
      if (!ctx) {
        try {
          ctx = c.getContext("webgl");
          if (ctx) contextType = "webgl1";
        } catch (_e) {}
      }
      if (!ctx) {
        // Canvas has a non-WebGL context (WebGPU or 2d). If hint wasn't
        // set, we can't know for sure — guess WebGPU if available.
        continue;
      }

      // Guard against null/invalid context state. getContextAttributes()
      // can return null on lost contexts or unusual canvas states.
      var attrs: WebGLContextAttributes = {};
      try {
        var raw = ctx.getContextAttributes();
        if (raw) attrs = raw;
      } catch (_e) {}

      var dbg = null;
      try { dbg = ctx.getExtension("WEBGL_debug_renderer_info"); } catch (_e) {}

      var info = {
        tier: contextType,
        version: "",
        shadingLanguageVersion: "",
        vendor: "",
        renderer: "",
        maxTextureSize: 0,
        maxCubeMapSize: 0,
        maxRenderbufferSize: 0,
        maxVertexAttribs: 0,
        maxCombinedTextureImageUnits: 0,
        antialiasing: !!attrs.antialias,
        preserveDrawingBuffer: !!attrs.preserveDrawingBuffer,
        extensions: [] as string[],
        caps: caps
      };

      try { info.version = ctx.getParameter(ctx.VERSION) || ""; } catch (_e) {}
      try { info.shadingLanguageVersion = ctx.getParameter(ctx.SHADING_LANGUAGE_VERSION) || ""; } catch (_e) {}
      try {
        // Use || "" fallback — getParameter can return null on lost contexts
        // or when the debug extension is partially exposed, and we want empty
        // strings (not JSON null) so the Go report and software-GPU detection
        // downstream always have a string to pattern-match on.
        info.vendor = (dbg ? ctx.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : ctx.getParameter(ctx.VENDOR)) || "";
      } catch (_e) {}
      try {
        info.renderer = (dbg ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER)) || "";
      } catch (_e) {}
      try { info.maxTextureSize = ctx.getParameter(ctx.MAX_TEXTURE_SIZE) || 0; } catch (_e) {}
      try { info.maxCubeMapSize = ctx.getParameter(ctx.MAX_CUBE_MAP_TEXTURE_SIZE) || 0; } catch (_e) {}
      try { info.maxRenderbufferSize = ctx.getParameter(ctx.MAX_RENDERBUFFER_SIZE) || 0; } catch (_e) {}
      try { info.maxVertexAttribs = ctx.getParameter(ctx.MAX_VERTEX_ATTRIBS) || 0; } catch (_e) {}
      try { info.maxCombinedTextureImageUnits = ctx.getParameter(ctx.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || 0; } catch (_e) {}
      try { info.extensions = ctx.getSupportedExtensions() || []; } catch (_e) {}

      // If the existing canvas's context is lost/stale (all queries returned
      // empty), probe a FRESH canvas to get real GPU info. This happens when
      // Scene3D has failed mid-initialization — the canvas still advertises
      // webgl2 but getParameter returns null for everything. A fresh canvas
      // gets a clean context straight from the browser/driver so we can
      // still report renderer/vendor for software-GPU detection and general
      // diagnostics.
      if (!info.renderer && !info.version && !info.maxTextureSize) {
        try {
          var fresh = document.createElement("canvas");
          fresh.width = 1;
          fresh.height = 1;
          var freshCtx = fresh.getContext("webgl2") || fresh.getContext("webgl");
          if (freshCtx) {
            var freshDbg = null;
            try { freshDbg = freshCtx.getExtension("WEBGL_debug_renderer_info"); } catch (_e) {}
            try { info.version = freshCtx.getParameter(freshCtx.VERSION) || info.version; } catch (_e) {}
            try { info.shadingLanguageVersion = freshCtx.getParameter(freshCtx.SHADING_LANGUAGE_VERSION) || info.shadingLanguageVersion; } catch (_e) {}
            try {
              info.vendor = (freshDbg ? freshCtx.getParameter(freshDbg.UNMASKED_VENDOR_WEBGL) : freshCtx.getParameter(freshCtx.VENDOR)) || info.vendor;
            } catch (_e) {}
            try {
              info.renderer = (freshDbg ? freshCtx.getParameter(freshDbg.UNMASKED_RENDERER_WEBGL) : freshCtx.getParameter(freshCtx.RENDERER)) || info.renderer;
            } catch (_e) {}
            try { info.maxTextureSize = freshCtx.getParameter(freshCtx.MAX_TEXTURE_SIZE) || info.maxTextureSize; } catch (_e) {}
            try { info.maxCubeMapSize = freshCtx.getParameter(freshCtx.MAX_CUBE_MAP_TEXTURE_SIZE) || info.maxCubeMapSize; } catch (_e) {}
            try { info.maxRenderbufferSize = freshCtx.getParameter(freshCtx.MAX_RENDERBUFFER_SIZE) || info.maxRenderbufferSize; } catch (_e) {}
            try { info.maxVertexAttribs = freshCtx.getParameter(freshCtx.MAX_VERTEX_ATTRIBS) || info.maxVertexAttribs; } catch (_e) {}
            try { info.maxCombinedTextureImageUnits = freshCtx.getParameter(freshCtx.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || info.maxCombinedTextureImageUnits; } catch (_e) {}
            try {
              var freshExts = freshCtx.getSupportedExtensions() || [];
              if (freshExts.length > 0) info.extensions = freshExts;
            } catch (_e) {}
            // Mark that the existing canvas had a stale context — useful diagnostic.
            (info as typeof info & {staleExistingContext: boolean}).staleExistingContext = true;
          }
        } catch (_e) {}
      }

      return info;
    }

    // No canvas matched WebGL — check if any canvas exists and WebGPU is
    // available (likely using WebGPU since we couldn't attach a WebGL ctx).
    if (canvases.length > 0 && caps.webgpuAvailable) {
      return {
        tier: "webgpu",
        version: "WebGPU",
        vendor: "",
        renderer: "(detected by elimination — no WebGL context on canvas)",
        maxTextureSize: 0,
        caps: caps
      };
    }

    return { tier: "none", caps: caps, version: "", vendor: "", renderer: "", maxTextureSize: 0 };
  };

})();
