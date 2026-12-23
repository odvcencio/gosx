// 30b — engine mounting: the engine factory registry, the built-in engine
// factories, and the mount and remount paths.
//
// Chunks: bootstrap.js, bootstrap-feature-engines.js.
// Depends on 30a for delegated listeners and on the scene and video modules
// the factories call. 30e disposes what this file mounts.
  // --------------------------------------------------------------------------
  // Engine mounting
  // --------------------------------------------------------------------------

  function resolveEngineFactory(entry) {
    const exportName = engineExportName(entry);
    if (!exportName) return null;
    return engineFactories[exportName] || null;
  }

  function engineExportName(entry) {
    return entry.component;
  }

  function normalizeEngineHandle(result) {
    if (typeof result === "function") {
      return { dispose: result };
    }
    if (result && typeof result === "object") {
      return result;
    }
    return {};
  }

  function engineUsesSharedRuntime(entry) {
    return entry && entry.runtime === "shared";
  }

  const pendingEngineRuntimes = new Map();

  const goWASMEngineModules = new Map();
  const goWASMEngineRegistrationTokens = new Map();
  const goWASMEngineRegistrationTokenEnv = "GOSX_GO_WASM_REGISTRATION_TOKEN";
  let goWASMEnginePageGeneration = 0;

  function engineUsesGoWASMRuntime(entry) {
    return Boolean(entry && entry.runtime === "go-wasm");
  }

  function goWASMEngineError(code, message, entry, cause) {
    const error = new Error(message);
    error.name = "GoSXGoWASMEngineError";
    error.code = code;
    if (entry) {
      error.component = String(entry.component || "");
      error.engineID = String(entry.id || "");
      error.programRef = String(entry.programRef || "");
    }
    if (cause) {
      error.cause = cause;
    }
    return error;
  }

  function goWASMEngineRegistrationToken() {
    if (
      typeof crypto === "undefined" ||
      !crypto ||
      typeof crypto.getRandomValues !== "function" ||
      typeof Uint32Array !== "function"
    ) {
      throw goWASMEngineError(
        "go-wasm-secure-random-missing",
        "secure random values are required to boot a Go-WASM engine",
      );
    }
    const words = new Uint32Array(4);
    crypto.getRandomValues(words);
    return Array.from(words, function(word) {
      return Number(word).toString(16).padStart(8, "0");
    }).join("");
  }

  window.__gosx_register_go_wasm_engine_factory = function(token, name, factory) {
    const registrationToken = String(token || "").trim();
    const component = String(name || "").trim();
    const active = goWASMEngineRegistrationTokens.get(registrationToken);
    if (!active || active.state !== "registering" || !component || typeof factory !== "function") {
      console.error("[gosx] rejected Go-WASM engine factory registration:", component || "<empty>");
      return false;
    }
    if (active.factories.has(component)) {
      console.error("[gosx] duplicate Go-WASM engine factory registration:", component);
      return false;
    }
    active.factories.set(component, factory);
    if (!active.registrationSettleScheduled) {
      active.registrationSettleScheduled = true;
      queueMicrotask(function() {
        active.registrationSettleScheduled = false;
        if (active.state === "registering" && active.factories.size > 0 && typeof active.resolveReady === "function") {
          active.resolveReady();
        }
      });
    }
    return true;
  };

  function goWASMEngineFactoryTimeoutMS() {
    const configured = Number(window.__gosx_go_wasm_factory_timeout_ms);
    if (Number.isFinite(configured) && configured > 0) {
      return Math.min(60000, Math.max(1, Math.floor(configured)));
    }
    return 10000;
  }

  async function instantiateGoWASMEngine(response, importObject) {
    if (typeof WebAssembly.instantiateStreaming === "function") {
      try {
        return await WebAssembly.instantiateStreaming(response.clone(), importObject);
      } catch (_streamError) {
        // Incorrect or stripped application/wasm content types are common in
        // static hosting. Fall back to bytes without issuing a second fetch.
      }
    }
    const bytes = await response.arrayBuffer();
    return WebAssembly.instantiate(bytes, importObject);
  }

  function invalidateGoWASMEngineModule(record, cause, state) {
    if (!record || record.state === "failed" || record.state === "exited") return;
    record.state = state || "failed";
    record.error = cause || goWASMEngineError(
      "go-wasm-module-invalidated",
      "Go-WASM engine module was invalidated",
      { programRef: record.programRef },
    );
    goWASMEngineRegistrationTokens.delete(record.token);
    if (goWASMEngineModules.get(record.programRef) === record) {
      goWASMEngineModules.delete(record.programRef);
    }
    if (record.controller && typeof record.controller.abort === "function") {
      try {
        record.controller.abort();
      } catch (_abortError) {
        // AbortController.abort is idempotent; tolerate incomplete shims.
      }
    }
    if (typeof record.rejectReady === "function") {
      record.rejectReady(record.error);
    }
    if (typeof record.rejectCancellation === "function") {
      record.rejectCancellation(record.error);
    }
    record.factories.clear();

    if (record.mountedIDs.size > 0 && gosxHost.engines && typeof gosxHost.engines.dispose === "function") {
      for (const engineID of Array.from(record.mountedIDs)) {
        const mounted = window.__gosx && window.__gosx.engines
          ? window.__gosx.engines.get(engineID)
          : null;
        if (mounted && mounted.moduleRecord === record) {
          gosxHost.engines.dispose(engineID);
        }
      }
    }
  }

  function cancelGoWASMEngineModuleIfUnused(record) {
    if (!record || record.state !== "booting" && record.state !== "registering") return;
    if (record.waiters.size > 0) return;
    invalidateGoWASMEngineModule(record, goWASMEngineError(
      "go-wasm-boot-cancelled",
      "Go-WASM engine module boot was cancelled because no mounts still need it",
      { programRef: record.programRef },
    ));
  }

  function attachGoWASMEngineWaiter(record, pending) {
    if (!record || !pending || pending.closed) return;
    if (pending.moduleWaiter === record) return;
    releaseGoWASMEngineWaiter(pending);
    pending.moduleWaiter = record;
    pending.moduleRecord = record;
    record.waiters.add(pending);
  }

  function releaseGoWASMEngineWaiter(pending) {
    if (!pending || !pending.moduleWaiter) return;
    const record = pending.moduleWaiter;
    pending.moduleWaiter = null;
    record.waiters.delete(pending);
    cancelGoWASMEngineModuleIfUnused(record);
  }

  // engine-load-progress:begin
  // How far the Go-WASM engine downloads are, for a page that wants a loading
  // bar. The document root carries:
  //
  //   --gosx-engine-load            0 to 1, a CSS custom property
  //   --gosx-engine-load-percent    the same as a whole number, 0 to 100, which
  //                                 a stylesheet can print with a counter
  //   data-gosx-engine-load         the same number, three decimals
  //   data-gosx-engine-load-state   "loading", "ready" or "failed"
  //
  // The number is the bytes read so far over the bytes expected, summed over
  // every engine module in flight, and never goes down. The expected size is
  // the entry's programSize (the module's uncompressed size from the build
  // manifest), else the response's Content-Length when the response is not
  // content-encoded. A compressed response's Content-Length counts encoded
  // bytes while the stream counts decoded ones, so it is never used for that.
  // With no known size the state is "loading" and the number is left unset
  // until the module is ready. Writes are limited to ten a second, apart from
  // the first and the last.
  const goWASMEngineLoads = new Map();
  let goWASMEngineLoadFloor = 0;
  let goWASMEngineLoadWrittenAt = 0;

  function goWASMEngineExpectedBytes(record, response) {
    const declared = Number(record.programSize);
    if (Number.isFinite(declared) && declared > 0) return declared;
    const headers = response && response.headers;
    if (headers && typeof headers.get === "function" && !headers.get("content-encoding")) {
      const length = Number(headers.get("content-length"));
      if (Number.isFinite(length) && length > 0) return length;
    }
    return 0;
  }

  function publishGoWASMEngineLoad(force) {
    const root = typeof document !== "undefined" && document ? document.documentElement : null;
    if (!root) return;
    const now = Date.now();
    if (!force && now - goWASMEngineLoadWrittenAt < 100) return;
    let received = 0;
    let total = 0;
    let known = true;
    let loading = false;
    let failed = false;
    goWASMEngineLoads.forEach(function(load) {
      if (load.state === "failed") failed = true;
      if (load.state === "loading") loading = true;
      if (load.total > 0) {
        received += Math.min(load.received, load.total);
        total += load.total;
      } else if (load.state === "loading") {
        known = false;
      }
    });
    const state = failed ? "failed" : loading ? "loading" : "ready";
    if (state === "ready") {
      goWASMEngineLoadFloor = 1;
    } else if (known && total > 0) {
      goWASMEngineLoadFloor = Math.max(goWASMEngineLoadFloor, Math.min(1, received / total));
    }
    goWASMEngineLoadWrittenAt = now;
    root.setAttribute("data-gosx-engine-load-state", state);
    if (state === "ready" || (known && total > 0)) {
      const text = goWASMEngineLoadFloor.toFixed(3);
      root.setAttribute("data-gosx-engine-load", text);
      if (root.style && typeof root.style.setProperty === "function") {
        root.style.setProperty("--gosx-engine-load", text);
        root.style.setProperty("--gosx-engine-load-percent", String(Math.floor(goWASMEngineLoadFloor * 100)));
      }
    }
  }

  // trackGoWASMEngineDownload returns a response that reads the same bytes and
  // counts them as they pass.
  function trackGoWASMEngineDownload(record, response) {
    const load = { received: 0, total: goWASMEngineExpectedBytes(record, response), state: "loading" };
    goWASMEngineLoads.set(record, load);
    publishGoWASMEngineLoad(true);
    if (!response || !response.body || typeof response.body.getReader !== "function" ||
        typeof ReadableStream !== "function" || typeof Response !== "function") {
      return response;
    }
    const reader = response.body.getReader();
    const counted = new ReadableStream({
      async pull(controller) {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        load.received += chunk.value.byteLength;
        publishGoWASMEngineLoad(false);
        controller.enqueue(chunk.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(counted, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  function finishGoWASMEngineDownload(record, state) {
    let load = goWASMEngineLoads.get(record);
    if (!load) {
      load = { received: 0, total: 0, state: "loading" };
      goWASMEngineLoads.set(record, load);
    }
    if (load.state !== "loading") return;
    load.state = state;
    if (state === "ready") load.received = load.total;
    publishGoWASMEngineLoad(true);
  }
  // engine-load-progress:end

  async function bootGoWASMEngineModule(record) {
    const programRef = record.programRef;
    const tinyGo = record.toolchain === "tinygo";
    const StandardGo = tinyGo ? window.__gosx.tinyGoWASMCtor : window.__gosx_standard_go_wasm_ctor;
    if (typeof StandardGo !== "function") {
      throw goWASMEngineError(
        "go-wasm-runtime-missing",
        "the isolated " + (tinyGo ? "TinyGo" : "standard-Go") + " wasm_exec asset must be loaded before a Go-WASM engine",
        { programRef: programRef },
      );
    }
    let response;
    try {
      response = await Promise.race([
        fetch(programRef, record.controller ? { signal: record.controller.signal } : {}),
        record.cancellation,
      ]);
    } catch (cause) {
      throw goWASMEngineError(
        "go-wasm-fetch-failed",
        "failed to fetch Go-WASM engine module " + programRef,
        { programRef: programRef },
        cause,
      );
    }
    if (!response.ok) {
      throw goWASMEngineError(
        "go-wasm-fetch-status",
        "Go-WASM engine fetch failed with status " + response.status,
        { programRef: programRef },
      );
    }

    response = trackGoWASMEngineDownload(record, response);
    const go = new StandardGo();
    if (!go.env || typeof go.env !== "object") go.env = {};
    go.env[goWASMEngineRegistrationTokenEnv] = record.token;
    let result;
    try {
      result = await Promise.race([
        instantiateGoWASMEngine(response, go.importObject),
        record.cancellation,
      ]);
    } catch (cause) {
      throw goWASMEngineError(
        "go-wasm-instantiate-failed",
        "failed to instantiate Go-WASM engine module " + programRef,
        { programRef: programRef },
        cause,
      );
    }

    finishGoWASMEngineDownload(record, "ready");

    const ready = new Promise(function(resolve, reject) {
      record.resolveReady = resolve;
      record.rejectReady = reject;
    });
    record.timeout = setTimeout(function() {
      record.rejectReady(goWASMEngineError(
        "go-wasm-factory-timeout",
        "timed out waiting for Go-WASM engine factory registration",
        { programRef: programRef },
      ));
    }, goWASMEngineFactoryTimeoutMS());

    record.state = "registering";
    goWASMEngineRegistrationTokens.set(record.token, record);
    let runResult;
    try {
      // TinyGo's js target reads the environment only at link time; the
      // synchronous registration phase inside go.run() reads this instead, so
      // clear it as soon as run returns. Nothing awaits between the set and
      // the clear, so concurrent module boots cannot see each other's token.
      window.__gosx.goWASMBootToken = record.token;
      runResult = go.run(result.instance);
      window.__gosx.goWASMBootToken = "";
      const exited = runResult && typeof runResult.then === "function"
        ? Promise.resolve(runResult).then(function() {
            return goWASMEngineError(
              "go-wasm-module-exited",
              "Go-WASM engine module exited",
              { programRef: programRef },
            );
          }, function(cause) {
            return goWASMEngineError(
              "go-wasm-run-failed",
              "Go-WASM engine module failed",
              { programRef: programRef },
              cause,
            );
          })
        : new Promise(function() {});
      record.exitSignal = exited;
      const startup = await Promise.race([
        ready.then(function() { return null; }),
        exited,
        record.cancellation,
      ]);
      if (startup) throw startup;

      // A standard-Go main that returns immediately leaves syscall/js factory
      // wrappers behind, but those wrappers can no longer resume the runtime.
      // Give the run promise one macrotask to report that terminal state before
      // publishing the module as ready.
      const immediateExit = await Promise.race([
        new Promise(function(resolve) { setTimeout(function() { resolve(null); }, 0); }),
        exited,
        record.cancellation,
      ]);
      if (immediateExit) throw immediateExit;
      record.state = "ready";
      exited.then(function(exitError) {
        if (record.state === "ready") {
          invalidateGoWASMEngineModule(record, exitError, "exited");
        }
      });
    } catch (cause) {
      if (cause && cause.name === "GoSXGoWASMEngineError") throw cause;
      throw goWASMEngineError(
        "go-wasm-run-failed",
        "Go-WASM engine module failed while starting",
        { programRef: programRef },
        cause,
      );
    } finally {
      clearTimeout(record.timeout);
      window.__gosx.goWASMBootToken = "";
      goWASMEngineRegistrationTokens.delete(record.token);
    }
    return record;
  }

  function loadGoWASMEngineModule(programRef, pending, toolchain, programSize) {
    let record = goWASMEngineModules.get(programRef);
    if (!record) {
      let rejectCancellation;
      record = {
        programRef,
        programSize,
        toolchain,
        token: goWASMEngineRegistrationToken(),
        state: "booting",
        error: null,
        factories: new Map(),
        waiters: new Set(),
        mountedIDs: new Set(),
        controller: typeof AbortController === "function" ? new AbortController() : null,
        cancellation: new Promise(function(_resolve, reject) { rejectCancellation = reject; }),
        rejectCancellation: null,
        resolveReady: null,
        rejectReady: null,
        timeout: 0,
        exitSignal: null,
        registrationSettleScheduled: false,
        boot: null,
      };
      record.rejectCancellation = rejectCancellation;
      goWASMEngineModules.set(programRef, record);
      record.boot = bootGoWASMEngineModule(record).catch(function(cause) {
        finishGoWASMEngineDownload(record, "failed");
        invalidateGoWASMEngineModule(record, cause, record.state === "exited" ? "exited" : "failed");
        throw cause;
      });
    }
    attachGoWASMEngineWaiter(record, pending);
    return record;
  }

  async function resolveGoWASMEngineFactory(entry, pending) {
    const programRef = String(entry && entry.programRef || "").trim();
    if (!programRef) {
      throw goWASMEngineError(
        "go-wasm-program-ref-missing",
        "Go-WASM engine requires a WASM programRef",
        entry,
      );
    }
    const record = loadGoWASMEngineModule(programRef, pending, entry && entry.toolchain, entry && entry.programSize);
    try {
      await record.boot;
    } finally {
      releaseGoWASMEngineWaiter(pending);
    }
    if (record.state !== "ready") {
      throw record.error || goWASMEngineError(
        "go-wasm-module-unavailable",
        "Go-WASM engine module is unavailable",
        entry,
      );
    }
    const component = String(entry.component || "").trim();
    const factory = record.factories.get(component);
    if (typeof factory !== "function") {
      throw goWASMEngineError(
        "go-wasm-factory-missing",
        "Go-WASM engine module did not register component " + component,
        entry,
      );
    }
    return { factory, moduleRecord: record };
  }

  function validateGoWASMEngineEntry(entry, seenIDs) {
    if (!engineUsesGoWASMRuntime(entry)) return null;
    if (!entry || typeof entry !== "object") {
      return goWASMEngineError("go-wasm-manifest-entry-invalid", "Go-WASM engine manifest entry must be an object", entry);
    }
    const engineID = String(entry.id || "").trim();
    const component = String(entry.component || "").trim();
    const programRef = String(entry.programRef || "").trim();
    const kind = String(entry.kind || "").trim();
    if (!engineID) {
      return goWASMEngineError("go-wasm-engine-id-missing", "Go-WASM engine requires an id", entry);
    }
    if (seenIDs && seenIDs.has(engineID)) {
      return goWASMEngineError("go-wasm-engine-id-duplicate", "Go-WASM engine id is duplicated: " + engineID, entry);
    }
    if (!component) {
      return goWASMEngineError("go-wasm-component-missing", "Go-WASM engine requires a component", entry);
    }
    if (!programRef) {
      return goWASMEngineError("go-wasm-program-ref-missing", "Go-WASM engine requires a WASM programRef", entry);
    }
    if (kind !== "worker" && kind !== "surface" && kind !== "video") {
      return goWASMEngineError("go-wasm-kind-invalid", "Go-WASM engine kind is invalid: " + kind, entry);
    }
    if (engineKindNeedsMount(kind) && !String(entry.mountId || entry.id || "").trim()) {
      return goWASMEngineError("go-wasm-mount-id-missing", "Go-WASM engine kind " + kind + " requires a mount id", entry);
    }
    if (seenIDs) seenIDs.add(engineID);
    return null;
  }

  function snapshotGoWASMEngineFallback(mount) {
    if (!mount || !mount.childNodes) return null;
    return Array.from(mount.childNodes, function(child) {
      return child && typeof child.cloneNode === "function" ? child.cloneNode(true) : null;
    }).filter(Boolean);
  }

  function restoreGoWASMEngineFallback(mount, snapshot) {
    if (!mount || !Array.isArray(snapshot)) return;
    clearChildren(mount);
    for (const child of snapshot) {
      mount.appendChild(typeof child.cloneNode === "function" ? child.cloneNode(true) : child);
    }
  }

  function pendingEngineOwned(pending) {
    return Boolean(
      pending &&
      !pending.closed &&
      pending.generation === goWASMEnginePageGeneration &&
      pendingEngineRuntimes.get(pending.id) === pending
    );
  }

  function disposePendingEngine(pending, restoreFallback) {
    if (!pending || pending.closed) return;
    const owned = pendingEngineOwned(pending);
    pending.closed = true;
    if (pendingEngineRuntimes.get(pending.id) === pending) {
      pendingEngineRuntimes.delete(pending.id);
    }
    releaseGoWASMEngineWaiter(pending);
    if (pending.workerRecord) pending.workerRecord.terminate();
    if (pending.factoryCleanup) {
      try {
        pending.factoryCleanup();
      } catch (error) {
        console.error("[gosx] pending engine cleanup failed:", error);
      }
      pending.factoryCleanup = null;
    }
    if (!owned) return;
    if (!pending.runtimeDisposed && pending.runtime && typeof pending.runtime.dispose === "function") {
      pending.runtimeDisposed = true;
      try {
        pending.runtime.dispose();
      } catch (disposeError) {
        console.error("[gosx] runtime dispose error for engine " + pending.id + ":", disposeError);
      }
    }
    if (restoreFallback && pending.fallbackSnapshot) {
      restoreGoWASMEngineFallback(pending.mount, pending.fallbackSnapshot);
    }
  }

  function transferPendingEngine(pending) {
    if (!pending || pending.closed) return false;
    if (!pendingEngineOwned(pending)) return false;
    pending.closed = true;
    pending.factoryCleanup = null;
    pendingEngineRuntimes.delete(pending.id);
    releaseGoWASMEngineWaiter(pending);
    return true;
  }

  function reportEngineIssue(value) {
    if (typeof window.__gosx?.reportIssue === "function") window.__gosx.reportIssue({scope: "engine", ...value()});
  }

  function reportGoWASMEngineModuleFailure(entry, mount, error) {
    console.error(`[gosx] failed to load engine module ${entry && entry.id || "<unknown>"}:`, error);
    if (typeof window.__gosx_emit === "function") {
      window.__gosx_emit("error", "engine", "failed to load engine module", {
        component: String(entry && entry.component || ""),
        engineID: String(entry && entry.id || ""),
        programRef: String(entry && entry.programRef || ""),
        code: error && error.code ? String(error.code) : "engine-module-load-failed",
        error: error && error.message ? String(error.message) : String(error),
      });
    }
    reportEngineIssue(() => ({
      type: "module",
      component: entry && entry.component,
      source: entry && entry.id,
      ref: entry && (entry.programRef || entry.component),
      element: mount,
      code: error && error.code ? String(error.code) : "engine-module-load-failed",
      message: error && error.message ? String(error.message) : `failed to load engine module ${entry && entry.id || "<unknown>"}`,
      error,
      fallback: "server",
    }));
  }

  function pixelSurfaceCapabilityEnabled(entry) {
    return Boolean(entry && Array.isArray(entry.capabilities) && entry.capabilities.includes("pixel-surface"));
  }

  function pixelSurfaceDimension(value, fallback) {
    const num = Math.floor(Number(value));
    return Number.isFinite(num) && num > 0 ? num : fallback;
  }

  function normalizePixelSurfaceScaling(value) {
    const mode = String(value || "pixel-perfect").trim().toLowerCase();
    switch (mode) {
      case "fill":
      case "stretch":
        return mode;
      default:
        return "pixel-perfect";
    }
  }

  function normalizePixelSurfaceClearColor(value) {
    const color = Array.isArray(value) ? value : [0, 0, 0, 255];
    const out = [0, 0, 0, 255];
    for (let i = 0; i < out.length; i += 1) {
      const num = Math.max(0, Math.min(255, Math.floor(Number(color[i])) || 0));
      out[i] = num;
    }
    return out;
  }

  function pixelSurfaceBackgroundColor(clearColor) {
    return "rgba(" + clearColor[0] + ", " + clearColor[1] + ", " + clearColor[2] + ", " + (clearColor[3] / 255) + ")";
  }

  function resolvePixelSurfaceConfig(entry, mount) {
    if (!pixelSurfaceCapabilityEnabled(entry)) {
      return null;
    }
    const source = entry && entry.pixelSurface && typeof entry.pixelSurface === "object" ? entry.pixelSurface : {};
    const widthAttr = mount && typeof mount.getAttribute === "function" ? mount.getAttribute("data-gosx-pixel-width") : "";
    const heightAttr = mount && typeof mount.getAttribute === "function" ? mount.getAttribute("data-gosx-pixel-height") : "";
    const scalingAttr = mount && typeof mount.getAttribute === "function" ? mount.getAttribute("data-gosx-pixel-scaling") : "";
    const width = pixelSurfaceDimension(source.width, pixelSurfaceDimension(widthAttr, 0));
    const height = pixelSurfaceDimension(source.height, pixelSurfaceDimension(heightAttr, 0));
    if (width <= 0 || height <= 0) {
      return null;
    }
    return {
      width,
      height,
      scaling: normalizePixelSurfaceScaling(source.scaling || scalingAttr),
      clearColor: normalizePixelSurfaceClearColor(source.clearColor),
      vsync: source.vsync !== false,
    };
  }

  function pixelSurfaceLayout(config, mount) {
    const rect = mount && typeof mount.getBoundingClientRect === "function" ? mount.getBoundingClientRect() : null;
    const surfaceWidth = Math.max(1, pixelSurfaceDimension(rect && rect.width, pixelSurfaceDimension(mount && mount.width, config.width)));
    const surfaceHeight = Math.max(1, pixelSurfaceDimension(rect && rect.height, pixelSurfaceDimension(mount && mount.height, config.height)));
    let drawWidth = surfaceWidth;
    let drawHeight = surfaceHeight;
    let scaleX = surfaceWidth / config.width;
    let scaleY = surfaceHeight / config.height;

    switch (config.scaling) {
      case "stretch":
        break;
      case "fill": {
        const scale = Math.min(scaleX, scaleY);
        drawWidth = config.width * scale;
        drawHeight = config.height * scale;
        scaleX = scale;
        scaleY = scale;
        break;
      }
      default: {
        const fit = Math.min(scaleX, scaleY);
        const scale = fit >= 1 ? Math.floor(fit) : fit;
        drawWidth = config.width * scale;
        drawHeight = config.height * scale;
        scaleX = scale;
        scaleY = scale;
        break;
      }
    }

    return {
      surfaceWidth,
      surfaceHeight,
      drawWidth,
      drawHeight,
      left: Math.max(0, (surfaceWidth - drawWidth) / 2),
      top: Math.max(0, (surfaceHeight - drawHeight) / 2),
      scaleX,
      scaleY,
    };
  }

  function pixelSurfaceWindowToPixel(windowX, windowY, mount, layout, config) {
    const rect = mount && typeof mount.getBoundingClientRect === "function"
      ? mount.getBoundingClientRect()
      : { left: 0, top: 0 };
    const localX = Number(windowX) - Number(rect.left || 0) - layout.left;
    const localY = Number(windowY) - Number(rect.top || 0) - layout.top;
    const pixelX = Math.floor(localX / Math.max(0.0001, layout.scaleX));
    const pixelY = Math.floor(localY / Math.max(0.0001, layout.scaleY));
    return {
      x: pixelX,
      y: pixelY,
      inside: pixelX >= 0 && pixelX < config.width && pixelY >= 0 && pixelY < config.height,
    };
  }

  function createPixelSurfaceRuntime(entry, mount) {
    const config = resolvePixelSurfaceConfig(entry, mount);
    if (!config || !mount || entry.kind !== "surface") {
      return null;
    }

    const pixels = new Uint8ClampedArray(config.width * config.height * 4);
    const fallbackChildren = mount && mount.childNodes ? Array.from(mount.childNodes) : [];
    const initialPosition = mount && mount.style ? String(mount.style.position || "") : "";
    const initialOverflow = mount && mount.style ? String(mount.style.overflow || "") : "";
    const initialBackgroundColor = mount && mount.style ? String(mount.style.backgroundColor || "") : "";
    let canvas = null;
    let ctx2d = null;
    let imageData = null;
    let layout = null;
    let resizeObserver = null;
    let presentHandle = 0;
    let disposed = false;

    function restoreMountFallback() {
      if (!mount) {
        return;
      }
      if (canvas && canvas.parentNode === mount) {
        mount.removeChild(canvas);
      }
      mount.removeAttribute("data-gosx-pixel-surface-mounted");
      mount.style.position = initialPosition;
      mount.style.overflow = initialOverflow;
      mount.style.backgroundColor = initialBackgroundColor;
      if (mount.childNodes && mount.childNodes.length === 0) {
        for (const child of fallbackChildren) {
          if (child && child.parentNode !== mount) {
            mount.appendChild(child);
          }
        }
      }
    }

    function ensureCanvas() {
      if (disposed) {
        return null;
      }
      if (canvas && ctx2d) {
        return canvas;
      }

      const nextCanvas = document.createElement("canvas");
      nextCanvas.setAttribute("data-gosx-pixel-surface", "true");
      nextCanvas.setAttribute("width", String(config.width));
      nextCanvas.setAttribute("height", String(config.height));
      nextCanvas.width = config.width;
      nextCanvas.height = config.height;
      nextCanvas.style.position = "absolute";
      nextCanvas.style.maxWidth = "none";
      nextCanvas.style.maxHeight = "none";
      nextCanvas.style.imageRendering = config.scaling === "pixel-perfect" ? "pixelated" : "auto";

      const nextCtx2d = typeof nextCanvas.getContext === "function" ? nextCanvas.getContext("2d") : null;
      if (!nextCtx2d) {
        return null;
      }
      if ("imageSmoothingEnabled" in nextCtx2d) {
        nextCtx2d.imageSmoothingEnabled = config.scaling !== "pixel-perfect";
      }

      canvas = nextCanvas;
      ctx2d = nextCtx2d;
      clearChildren(mount);
      if (!mount.style.position) {
        mount.style.position = "relative";
      }
      mount.style.overflow = "hidden";
      mount.style.backgroundColor = pixelSurfaceBackgroundColor(config.clearColor);
      mount.setAttribute("data-gosx-pixel-surface-mounted", "true");
      mount.appendChild(canvas);
      applyLayout();
      if (!resizeObserver && typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(function() {
          applyLayout();
        });
        resizeObserver.observe(mount);
      }
      return canvas;
    }

    function applyLayout() {
      if (!canvas) {
        return null;
      }
      layout = pixelSurfaceLayout(config, mount);
      canvas.style.left = layout.left + "px";
      canvas.style.top = layout.top + "px";
      canvas.style.width = layout.drawWidth + "px";
      canvas.style.height = layout.drawHeight + "px";
      const crisp = config.scaling === "pixel-perfect" && layout.scaleX >= 1 && layout.scaleY >= 1;
      canvas.style.imageRendering = crisp ? "pixelated" : "auto";
      if (ctx2d && "imageSmoothingEnabled" in ctx2d) {
        ctx2d.imageSmoothingEnabled = !crisp;
      }
      return layout;
    }

    function copyPixelsIntoImageData() {
      if (!ctx2d) {
        return null;
      }
      if ((!imageData || imageData.width !== config.width || imageData.height !== config.height) && typeof ctx2d.createImageData === "function") {
        imageData = ctx2d.createImageData(config.width, config.height);
      }
      if (imageData && imageData.data && typeof imageData.data.set === "function") {
        imageData.data.set(pixels);
        return imageData;
      }
      return {
        width: config.width,
        height: config.height,
        data: pixels,
      };
    }

    function drawNow() {
      presentHandle = 0;
      if (!ensureCanvas() || !ctx2d || typeof ctx2d.putImageData !== "function") {
        return;
      }
      const data = copyPixelsIntoImageData();
      if (!data) {
        return;
      }
      ctx2d.putImageData(data, 0, 0);
    }

    function present() {
      if (!ensureCanvas()) {
        return api;
      }
      if (!config.vsync) {
        drawNow();
        return api;
      }
      if (!presentHandle) {
        presentHandle = engineFrame(function() {
          drawNow();
        });
      }
      return api;
    }

    const api = {
      id: entry.id,
      width: config.width,
      height: config.height,
      stride: config.width * 4,
      scaling: config.scaling,
      clearColor: config.clearColor.slice(),
      vsync: config.vsync,
      pixels,
      get mount() {
        return mount;
      },
      get canvas() {
        ensureCanvas();
        return canvas;
      },
      get context() {
        ensureCanvas();
        return ctx2d;
      },
      clear() {
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i] = config.clearColor[0];
          pixels[i + 1] = config.clearColor[1];
          pixels[i + 2] = config.clearColor[2];
          pixels[i + 3] = config.clearColor[3];
        }
        return api;
      },
      layout() {
        ensureCanvas();
        return applyLayout();
      },
      present,
      toPixel(windowX, windowY) {
        ensureCanvas();
        const currentLayout = layout || applyLayout();
        return currentLayout
          ? pixelSurfaceWindowToPixel(windowX, windowY, mount, currentLayout, config)
          : { x: 0, y: 0, inside: false };
      },
      dispose() {
        disposed = true;
        if (presentHandle) {
          cancelEngineFrame(presentHandle);
          presentHandle = 0;
        }
        if (resizeObserver && typeof resizeObserver.disconnect === "function") {
          resizeObserver.disconnect();
        }
        resizeObserver = null;
        restoreMountFallback();
        canvas = null;
        ctx2d = null;
        imageData = null;
        layout = null;
      },
    };
    api.clear();
    return api;
  }

  function createEngineRuntime(entry, mount, pending, surface) {
    let programPromise = null;
    let pixelSurface = surface;

    async function loadProgram() {
      if (!entry.programRef) {
        return null;
      }
      if (!programPromise) {
        const format = inferProgramFormat(entry);
        programPromise = fetchProgram(entry.programRef, format).then(function(data) {
          return data == null ? null : { data, format };
        });
      }
      return programPromise;
    }

    function frame() {
      if (pixelSurface === undefined) {
        pixelSurface = createPixelSurfaceRuntime(entry, mount);
      }
      return pixelSurface || null;
    }

    return {
      mode: entry.runtime || "",
      available() {
        return sharedEngineRuntimeAvailable(entry);
      },
      async hydrateFromProgramRef() {
        const program = await loadProgram();
        return pendingEngineOwned(pending) ? hydrateSharedEngineProgram(entry, program) : null;
      },
      tick() {
        return tickSharedEngineRuntime(entry);
      },
      renderFrame(timeSeconds, width, height) {
        return renderSharedEngineFrame(entry, timeSeconds, width, height);
      },
      frame,
      pixelSurface: frame,
      dispose() {
        if (pixelSurface) pixelSurface.dispose();
        disposeSharedEngineRuntime(entry);
      },
    };
  }

  function sharedEngineRuntimeBridge() {
    return {
      tick: window.__gosx_tick_engine,
      render: window.__gosx_render_engine,
      dispose: window.__gosx_engine_dispose,
    };
  }

  function sharedEngineRuntimeAvailable(entry) {
    const bridge = sharedEngineRuntimeBridge();
    return engineUsesSharedRuntime(entry)
      && typeof window.__gosx_hydrate === "function"
      && typeof bridge.tick === "function"
      && typeof bridge.render === "function"
      && typeof bridge.dispose === "function";
  }

  function hydrateSharedEngineProgram(entry, program) {
    return program ? window.__gosx_hydrate(
      "scene3d",
      entry.id,
      entry.component,
      JSON.stringify(entry.props || {}),
      program.data,
      program.format || "json",
    ) : [];
  }

  function tickSharedEngineRuntime(entry) {
    const bridge = sharedEngineRuntimeBridge();
    if (!engineUsesSharedRuntime(entry) || typeof bridge.tick !== "function") {
      return [];
    }
    return decodeEngineCommands(bridge.tick(entry.id));
  }

  function renderSharedEngineFrame(entry, timeSeconds, width, height) {
    const bridge = sharedEngineRuntimeBridge();
    if (!engineUsesSharedRuntime(entry) || typeof bridge.render !== "function") {
      return null;
    }
    return decodeEngineRenderBundle(bridge.render(entry.id, timeSeconds, width, height));
  }

  function disposeSharedEngineRuntime(entry) {
    const bridge = sharedEngineRuntimeBridge();
    if (!engineUsesSharedRuntime(entry) || typeof bridge.dispose !== "function") {
      return;
    }
    bridge.dispose(entry.id);
  }

  function decodeEngineCommands(result) {
    if (typeof result !== "string" || !result || result === "[]") return [];
    if (result.startsWith("error:") || result.startsWith("marshal:")) {
      console.error("[gosx] engine runtime error:", result);
      return [];
    }
    try {
      const commands = JSON.parse(result);
      return Array.isArray(commands) ? commands : [];
    } catch (e) {
      console.error("[gosx] failed to decode engine commands:", e);
      return [];
    }
  }

  function decodeEngineRenderBundle(result) {
    if (result == null || typeof result !== "string" || result === "") {
      return null;
    }
    if (result.startsWith("error:") || result.startsWith("marshal:")) {
      console.error("[gosx] engine runtime error:", result);
      return null;
    }
    try {
      const bundle = JSON.parse(result);
      return normalizeEngineRenderBundle(bundle);
    } catch (e) {
      console.error("[gosx] failed to decode engine render bundle:", e);
      return null;
    }
  }

  function normalizeEngineRenderBundle(bundle) {
    if (!bundle || typeof bundle !== "object") {
      return null;
    }
    bundle.camera = sceneRenderCamera(bundle.camera);
    bundle.labels = Array.isArray(bundle.labels) ? bundle.labels.map(function(label, index) {
      const item = label && typeof label === "object" ? label : {};
      return {
        id: item.id || ("scene-label-" + index),
        text: typeof item.text === "string" ? item.text : "",
        className: sceneLabelClassName(item),
        position: {
          x: sceneNumber(item.position && item.position.x, 0),
          y: sceneNumber(item.position && item.position.y, 0),
        },
      depth: sceneNumber(item.depth, 0),
      priority: sceneNumber(item.priority, 0),
      maxWidth: Math.max(48, sceneNumber(item.maxWidth, 180)),
      maxLines: Math.max(0, Math.floor(sceneNumber(item.maxLines, 0))),
      overflow: normalizeTextLayoutOverflow(item.overflow),
      font: typeof item.font === "string" && item.font ? item.font : '600 13px "IBM Plex Sans", "Segoe UI", sans-serif',
        lineHeight: Math.max(12, sceneNumber(item.lineHeight, 18)),
        color: typeof item.color === "string" && item.color ? item.color : "#ecf7ff",
        background: typeof item.background === "string" && item.background ? item.background : "rgba(8, 21, 31, 0.82)",
        borderColor: typeof item.borderColor === "string" && item.borderColor ? item.borderColor : "rgba(141, 225, 255, 0.24)",
        offsetX: sceneNumber(item.offsetX, 0),
        offsetY: sceneNumber(item.offsetY, -14),
        anchorX: Math.max(0, Math.min(1, sceneNumber(item.anchorX, 0.5))),
        anchorY: Math.max(0, Math.min(1, sceneNumber(item.anchorY, 1))),
        collision: normalizeSceneLabelCollision(item.collision),
        occlude: sceneBool(item.occlude, false),
        whiteSpace: normalizeSceneLabelWhiteSpace(item.whiteSpace),
        textAlign: normalizeSceneLabelAlign(item.textAlign),
      };
    }).filter(function(label) {
      return label.text.trim() !== "";
    }) : [];
    bundle.html = Array.isArray(bundle.html) ? bundle.html.map(function(entry, index) {
      const item = entry && typeof entry === "object" ? entry : {};
      const mode = normalizeSceneHTMLMode(item.mode, "dom");
      const fallback = typeof item.fallback === "string" && item.fallback.trim()
        ? item.fallback.trim()
        : (mode === "texture" ? "dom-overlay" : "");
      const fallbackReason = typeof item.fallbackReason === "string" && item.fallbackReason.trim()
        ? item.fallbackReason.trim()
        : (mode === "texture" ? "html-texture-manager-unavailable" : "");
      const textureWidth = Math.max(0, Math.floor(sceneNumber(item.textureWidth, 0)));
      const textureHeight = Math.max(0, Math.floor(sceneNumber(item.textureHeight, 0)));
      const textureBytes = Math.max(0, Math.floor(sceneNumber(item.textureBytes, textureWidth * textureHeight * 4)));
      const textureMaxBytes = Math.max(0, Math.floor(sceneNumber(item.textureMaxBytes, sceneNumber(item.maxTexturePixels, 0) * 4)));
      return {
        id: item.id || ("scene-html-" + index),
        target: typeof item.target === "string" && item.target.trim() ? item.target.trim() : (typeof item.targetID === "string" ? item.targetID.trim() : ""),
        mode,
        html: typeof item.html === "string" ? item.html : (typeof item.markup === "string" ? item.markup : ""),
        className: sceneLabelClassName(item),
        fallback,
        fallbackReason,
        textureKey: typeof item.textureKey === "string" ? item.textureKey.trim() : "",
        textureWidth,
        textureHeight,
        textureBytes,
        textureMaxBytes,
        textureOverBudget: sceneBool(item.textureOverBudget, textureMaxBytes > 0 && textureBytes > textureMaxBytes),
        textureReady: sceneBool(item.textureReady, false),
        surfaceWidth: Math.max(0, sceneNumber(item.surfaceWidth, 0)),
        surfaceHeight: Math.max(0, sceneNumber(item.surfaceHeight, 0)),
        position: {
          x: sceneNumber(item.position && item.position.x, 0),
          y: sceneNumber(item.position && item.position.y, 0),
        },
        depth: sceneNumber(item.depth, 0),
        priority: sceneNumber(item.priority, 0),
        width: Math.max(1, sceneNumber(item.width, 180)),
        height: Math.max(1, sceneNumber(item.height, 72)),
        opacity: clamp01(sceneNumber(item.opacity, 1)),
        offsetX: sceneNumber(item.offsetX, 0),
        offsetY: sceneNumber(item.offsetY, 0),
        anchorX: Math.max(0, Math.min(1, sceneNumber(item.anchorX, 0.5))),
        anchorY: Math.max(0, Math.min(1, sceneNumber(item.anchorY, 0.5))),
        occlude: sceneBool(item.occlude, false),
        pointerEvents: normalizeSceneHTMLPointerEvents(item.pointerEvents, "none"),
      };
    }).filter(function(entry) {
      return entry.html.trim() !== "";
    }) : [];
    bundle.positions = sceneFloatArray(bundle.positions);
    bundle.colors = sceneFloatArray(bundle.colors);
    bundle.worldPositions = sceneFloatArray(bundle.worldPositions);
    bundle.worldColors = sceneFloatArray(bundle.worldColors);
    bundle.surfaces = Array.isArray(bundle.surfaces) ? bundle.surfaces.map(function(surface, index) {
      const item = surface && typeof surface === "object" ? surface : {};
      return Object.assign({}, item, {
        id: item.id || ("scene-surface-" + index),
        sourceKind: typeof item.sourceKind === "string" ? item.sourceKind.trim() : "",
        sourceID: typeof item.sourceID === "string" ? item.sourceID.trim() : "",
        textureKey: typeof item.textureKey === "string" ? item.textureKey.trim() : "",
        textureWidth: Math.max(0, Math.floor(sceneNumber(item.textureWidth, 0))),
        textureHeight: Math.max(0, Math.floor(sceneNumber(item.textureHeight, 0))),
        textureBytes: Math.max(0, Math.floor(sceneNumber(item.textureBytes, 0))),
        textureMaxBytes: Math.max(0, Math.floor(sceneNumber(item.textureMaxBytes, 0))),
        textureReady: sceneBool(item.textureReady, false),
      });
    }) : [];
    return bundle;
  }

  function sceneFloatArray(values) {
    if (values instanceof Float32Array) {
      return values;
    }
    if (Array.isArray(values)) {
      return new Float32Array(values);
    }
    return new Float32Array(0);
  }

  function engineKindNeedsMount(kind) {
    return kind === "surface" || kind === "video";
  }

  function engineCapabilityUnsupportedMessage(entry, status) {
    const custom = entry && entry.props && entry.props.unsupportedMessage;
    if (typeof custom === "string" && custom.trim() !== "") {
      return custom.trim();
    }
    const missing = status && status.missing && status.missing.length > 0
      ? status.missing.join(", ")
      : "required browser APIs";
    return `This experience requires ${missing} support. Use a current browser with hardware acceleration enabled.`;
  }

  function isEngineFallbackContent(node) {
    if (!node) return false;
    if (node.nodeType === 3) return String(node.textContent || "").trim() !== "";
    const tag = String(node.tagName || "").toUpperCase();
    if (node.nodeType !== 1 || node.hidden || node.hasAttribute("hidden") ||
        /^(SCRIPT|STYLE|TEMPLATE|LINK|META)$/.test(tag)) return false;
    if (/^(SVG|IMG|CANVAS|VIDEO|AUDIO|IFRAME|INPUT|SELECT|TEXTAREA|PROGRESS|METER)$/.test(tag)) return true;
    return Array.from(node.childNodes || []).some(isEngineFallbackContent);
  }

  function showEngineCapabilityUnsupported(mount, entry, status) {
    if (!mount || !document || typeof document.createElement !== "function") {
      return;
    }
    // The server authored fallback remains usable when the enhanced engine
    // cannot mount. Replace only our previous capability notice on retries.
    const previous = mount.querySelector && mount.querySelector("[data-gosx-engine-unsupported]");
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    const authoredFallback = Array.from(mount.childNodes || []).some(isEngineFallbackContent);
    const wrapper = document.createElement("div");
    wrapper.setAttribute("class", "gosx-engine-unsupported");
    wrapper.setAttribute("data-gosx-engine-unsupported", "true");
    wrapper.setAttribute("data-gosx-engine-unsupported-reason", "missing-capability");
    if (authoredFallback) {
      // Keep a terminal marker for readiness consumers without covering the
      // useful server-rendered alternative with an unsupported-experience alert.
      wrapper.setAttribute("hidden", "");
    } else {
      wrapper.setAttribute("role", "alert");
      wrapper.textContent = engineCapabilityUnsupportedMessage(entry, status);
    }
    mount.appendChild(wrapper);
    return authoredFallback;
  }

  function reportMissingEngineCapabilities(entry, mount, status, authoredFallback) {
    const missing = status.missing.join(", ");
    const level = authoredFallback ? "warn" : "error";
    console[level](`[gosx] missing required engine capabilities for ${entry.id}: ${missing}`);
    if (typeof window.__gosx_emit === "function") {
      window.__gosx_emit(level, "engine", "missing required engine capabilities", {
        component: String(entry.component || ""),
        engineID: String(entry.id || ""),
        missingCapabilities: status.missing.slice(),
        requiredCapabilities: status.required.slice(),
      });
    }
    reportEngineIssue(() => ({
      type: "capability",
      severity: authoredFallback ? "warning" : "error",
      component: entry.component,
      source: entry.id,
      ref: status.missing.join(" "),
      element: mount,
      message: `missing required engine capabilities: ${missing}`,
      fallback: authoredFallback ? "authored" : "unsupported",
    }));
  }

  function createEngineContext(entry, mount, runtime, capabilityStatus, pending) {
    const isCurrent = () => {
      if (pendingEngineOwned(pending)) return true;
      const record = window.__gosx && window.__gosx.engines && window.__gosx.engines.get(entry.id);
      return !!(pending && pending.generation === goWASMEnginePageGeneration && record && !record.disposed && record.context === context);
    };
    // A runtime that decodes and validates a batch itself, and hands the page
    // every change as JSON text, needs nothing decoded here: the page would
    // only decode what the runtime decodes again.
    const batchObjectStart = /^[ \t\n\r]*\{/;
    function runtimeDecodesBatches() {
      const batch = window.__gosx_set_input_batch;
      const notify = window.__gosx_notify_shared_signal;
      return typeof batch === "function" && batch.batchDelivery === true && typeof notify === "function" && typeof notify.batch === "function";
    }
    const batchEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
    const batchDecoder = typeof TextDecoder === "function" ? new TextDecoder() : null;
    // Hands the batch text to the runtime. When the loader has published the runtime's exports on
    // __gosx_set_input_batch, the text goes straight into the runtime's memory and one export
    // applies it. A call through the function makes TinyGo start a goroutine for every batch, with
    // a stack that is a block of the runtime's heap, and the exports run on the stack the call
    // already has. The exports report a refusal as the message the function would return after
    // "error: ".
    function sendSignalBatch(encoded, changedOnly) {
      const batch = window.__gosx_set_input_batch;
      const wasm = batch.exports;
      if (batchEncoder && batchDecoder && wasm && typeof wasm.gosx_batch_apply === "function" && typeof wasm.gosx_batch_reserve === "function") {
        const room = encoded.length * 3;
        // A pointer comes back as a signed 32-bit number; >>> 0 reads it as an address above 2 GiB too.
        const at = wasm.gosx_batch_reserve(room) >>> 0;
        // The memory may have grown to make room, so the view is made after the call.
        const written = batchEncoder.encodeInto(encoded, new Uint8Array(wasm.memory.buffer, at, room)).written;
        if (wasm.gosx_batch_apply(written, changedOnly ? 1 : 0) !== 0) {
          const length = wasm.gosx_batch_error_length();
          const message = length > 0 ? batchDecoder.decode(new Uint8Array(wasm.memory.buffer, wasm.gosx_batch_error() >>> 0, length)) : "";
          throw new Error("error: " + message);
        }
        return null;
      }
      const error = batch(encoded, changedOnly);
      if (error) throw new Error(String(error));
      return null;
    }
    function applySignalBatch(values, encoded, changedOnly) {
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new TypeError("signal batch must be an object");
      let names = Object.keys(values);
      if (names.some(name => !name.trim())) throw new TypeError("signal name is required");
      if (!names.length) return null;
      if (runtimeDecodesBatches()) return sendSignalBatch(encoded, changedOnly);
      gosxReadSharedSignal(names[0], undefined);
      const store = window.__gosx.sharedSignals;
      const batch = window.__gosx_set_input_batch;
      // Snapshot writes may omit unchanged values. The VM compares its live
      // Values; this fallback compares the live browser store without caching
      // sender identities that another component could have edited.
      if (changedOnly && typeof batch !== "function") {
        names = names.filter(name => !store.values.has(name) || JSON.stringify(store.values.get(name)) !== JSON.stringify(values[name]));
      }
      const before = names.map(name => [name, store.values.has(name), store.values.get(name)]);
      // Prime all browser reads before the VM notifies any batch subscriber.
      for (const name of names) store.values.set(name, values[name]);
      try {
        if (typeof batch === "function") {
          const error = batch(encoded, changedOnly);
          if (error) throw new Error(String(error));
        } else {
          for (const name of names) gosxNotifySharedSignal(name, JSON.stringify(values[name]));
        }
      } catch (error) {
        for (const [name, existed, value] of before) {
          if (existed) store.values.set(name, value); else store.values.delete(name);
        }
        throw error;
      }
      return null;
    }
    const context = {
      id: entry.id,
      kind: entry.kind,
      component: entry.component,
      mount: mount,
      props: entry.props || {},
      capabilities: entry.capabilities || [],
      requiredCapabilities: capabilityStatus.required,
      capabilityStatus: capabilityStatus,
      // supports asks the browser, now, whether it has a capability: the
      // probe the page runs for requiredCapabilities, for a capability the
      // engine only prefers ("webgpu" or "webgl2" for a renderer).
      supports(capability) {
        return typeof browserCapabilitySupported === "function" && Boolean(browserCapabilitySupported(capability));
      },
      programRef: entry.programRef || "",
      runtimeMode: entry.runtime || "",
      runtime: runtime,
      getSignal(name) {
        if (!isCurrent()) return undefined;
        return gosxReadSharedSignal(name, undefined);
      },
      setSignal(name, value) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        return setSharedSignalValue(name, value);
      },
      setSignals(values) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        return applySignalBatch(values, JSON.stringify(values), false);
      },
      setSignalsJSON(encoded, changedOnly) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        if (typeof encoded !== "string") throw new TypeError("signal batch must be JSON");
        if (runtimeDecodesBatches()) {
          if (!batchObjectStart.test(encoded)) throw new TypeError("signal batch must be an object");
          return sendSignalBatch(encoded, changedOnly === true);
        }
        return applySignalBatch(JSON.parse(encoded), encoded, changedOnly === true);
      },
      // Drop the calls at or below `through` from the mailbox in a call signal.
      // An entry with no usable ID can never be answered, so it goes too. The
      // read and the write happen in one step, so a call that an island appends
      // cannot slip in between. A signal that holds one call is not a mailbox
      // and is left alone. The Go engine asks for this from the event loop when
      // it answers calls from a goroutine (wasm.ServeCallsAsync); a worker's
      // page host does the same for its engine. Returns whether it wrote.
      trimCalls(name, through) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        const list = gosxReadSharedSignal(name, undefined);
        if (!Array.isArray(list)) return false;
        const limit = Number(through) || 0;
        const kept = list.filter(call => call && (Number(call.ID) || 0) > limit);
        if (kept.length === list.length) return false;
        setSharedSignalValue(name, kept);
        return true;
      },
      subscribeSignal(name, handler, options) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        return gosxSubscribeSharedSignal(name, function(value, signalName) {
          if (isCurrent()) handler(value, signalName);
        }, options);
      },
      subscribeSignalJSON(name, handler, options) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        const listener = function(value, signalName, encoded) {
          if (isCurrent()) handler(typeof encoded === "string" ? encoded : JSON.stringify(value), signalName);
        };
        // The handler takes the JSON text, so the store need not decode the value for it.
        listener.json = true;
        return gosxSubscribeSharedSignal(name, listener, options);
      },
      navigate(target, options) {
        if (!isCurrent()) return Promise.reject(new Error("engine context is disposed"));
        const navigation = window.__gosx && window.__gosx.navigation;
        if (navigation && typeof navigation.navigate === "function") return navigation.navigate(target, options);
        if (options && options.replace) window.location.replace(target);
        else window.location.assign(target);
        return Promise.resolve(false);
      },
      scene3D(method, target, ...args) {
        if (!isCurrent()) throw new Error("engine context is disposed");
        const scene = window.__gosx && window.__gosx.scene3d;
        if (!scene || typeof scene[method] !== "function") throw new Error("Scene3D command bridge is unavailable");
        return scene[method](target, ...args);
      },
      isCurrent,
      _setPendingCleanup(cleanup) {
        pending.factoryCleanup = cleanup;
      },
      emit: function(name, detail) {
        document.dispatchEvent(new CustomEvent("gosx:engine:" + name, {
          detail: { engineID: entry.id, component: entry.component, detail: detail },
        }));
      },
    };
    return context;
  }

  async function mountEngine(entry, preflightError) {
    const existing = window.__gosx.engines.get(entry.id);
    if (existing) {
      gosxHost.engines.dispose(entry.id);
    }
    const existingPending = pendingEngineRuntimes.get(entry.id);
    if (existingPending) {
      disposePendingEngine(existingPending, true);
    }

    const mount = resolveEngineMount(entry);
    if (engineKindNeedsMount(entry.kind) && !mount) return;
    if (preflightError) {
      reportGoWASMEngineModuleFailure(entry, mount, preflightError);
      return;
    }

    // Claim this engine id and page generation before the first asynchronous
    // capability probe. A dispose/rebootstrap can then revoke the claim while
    // the probe is pending instead of allowing the older mount to publish into
    // the new page generation.
    const pending = {
      id: entry.id,
      generation: goWASMEnginePageGeneration,
      runtime: null,
      mount,
      fallbackSnapshot: engineUsesGoWASMRuntime(entry) ? snapshotGoWASMEngineFallback(mount) : null,
      moduleWaiter: null,
      moduleRecord: null,
      runtimeDisposed: false,
      factoryCleanup: null,
      closed: false,
    };
    pendingEngineRuntimes.set(entry.id, pending);
    await prepareRuntimeCapabilityProbe(entry);
    while (!gosxHost.lifecycle.documentActive() && pendingEngineOwned(pending)) {
      await gosxHost.lifecycle.whenDocumentActive();
    }
    if (!pendingEngineOwned(pending)) {
      disposePendingEngine(pending, true);
      return;
    }
    const capabilityStatus = engineCapabilityStatus(entry);
    applyRuntimeCapabilityState(mount, "engine", capabilityStatus);
    if (!capabilityStatus.ok) {
      disposePendingEngine(pending, true);
      const authoredFallback = showEngineCapabilityUnsupported(mount, entry, capabilityStatus);
      reportMissingEngineCapabilities(entry, mount, capabilityStatus, authoredFallback);
      return;
    }
    const surface = await window.__gosx_prepare_engine_surface?.(entry, mount).catch(error => { disposePendingEngine(pending, true); throw error; });
    if (!pendingEngineOwned(pending)) { surface?.dispose(); return; }
    const runtime = createEngineRuntime(entry, mount, pending, surface);
    pending.runtime = runtime;
    const ctx = createEngineContext(entry, mount, runtime, capabilityStatus, pending);
    if (entry.props && entry.props.audio && window.__gosx && window.__gosx.audio && typeof window.__gosx.audio.registerManifest === "function") {
      window.__gosx.audio.registerManifest(entry.props.audio);
    }
    let factory;
    let moduleRecord = null;
    try {
      const resolved = await resolveMountedEngineFactory(entry, pending);
      factory = resolved.factory;
      moduleRecord = resolved.moduleRecord;
    } catch (e) {
      const owned = pendingEngineOwned(pending);
      disposePendingEngine(pending, true);
      if (!owned) return;
      reportGoWASMEngineModuleFailure(entry, mount, e);
      return;
    }
    if (!pendingEngineOwned(pending)) {
      disposePendingEngine(pending, true);
      return;
    }
    if (typeof factory !== "function") {
      disposePendingEngine(pending, true);
      console.warn(`[gosx] no engine factory registered for ${entry.component}`);
      if (typeof window.__gosx_emit === "function") {
        window.__gosx_emit("warn", "engine", "no engine factory registered", {
          component: String(entry.component || ""),
          engineID: String(entry.id || ""),
        });
      }
      reportEngineIssue(() => ({
        type: "factory",
        component: entry.component,
        source: entry.id,
        ref: entry.component,
        element: mount,
        message: `no engine factory registered for ${entry.component}`,
        fallback: "server",
      }));
      return;
    }

    try {
      // A native navigation may have begun during the module download. Keep
      // factories dormant until that navigation is canceled or BFCache resumes.
      while (!gosxHost.lifecycle.documentActive() && pendingEngineOwned(pending)) {
        await gosxHost.lifecycle.whenDocumentActive();
      }
      if (!pendingEngineOwned(pending)) {
        disposePendingEngine(pending, true);
        return;
      }
      const mounted = await runEngineFactory(factory, ctx);
      if (!pendingEngineOwned(pending)) {
        if (mounted.handle && typeof mounted.handle.dispose === "function") {
          try {
            mounted.handle.dispose();
          } catch (disposeError) {
            console.error("[gosx] dispose error for stale engine " + entry.id + ":", disposeError);
          }
        }
        disposePendingEngine(pending, true);
        return;
      }
      if (moduleRecord && moduleRecord.state !== "ready") {
        if (mounted.handle && typeof mounted.handle.dispose === "function") {
          mounted.handle.dispose();
        }
        throw moduleRecord.error || goWASMEngineError(
          "go-wasm-module-unavailable",
          "Go-WASM engine module became unavailable before mount publication",
          entry,
        );
      }
      if (!transferPendingEngine(pending)) {
        if (mounted.handle && typeof mounted.handle.dispose === "function") mounted.handle.dispose();
        disposePendingEngine(pending, true);
        return;
      }
      rememberMountedEngine(entry, mount, mounted.context, mounted.handle, moduleRecord, pending.fallbackSnapshot);
    } catch (e) {
      const owned = pendingEngineOwned(pending);
      disposePendingEngine(pending, !ctx._ssr);
      if (!owned) return;
      console.error(`[gosx] failed to mount engine ${entry.id}:`, e);
      if (typeof window.__gosx_emit === "function") {
        window.__gosx_emit("error", "engine", "failed to mount engine", {
          component: String(entry.component || ""),
          engineID: String(entry.id || ""),
          error: e && e.message ? String(e.message) : String(e),
          stack: e && e.stack ? String(e.stack) : "",
        });
      }
      reportEngineIssue(() => ({
        type: "mount",
        component: entry.component,
        source: entry.id,
        ref: entry.programRef || entry.component,
        element: mount,
        message: `failed to mount engine ${entry.id}`,
        error: e,
        fallback: "server",
      }));
    }
  }

  function resolveEngineMount(entry) {
    if (!engineKindNeedsMount(entry.kind)) {
      return null;
    }
    const mountID = entry.mountId || entry.id;
    const mount = document.getElementById(mountID);
    if (!mount) {
      console.warn(`[gosx] engine mount #${mountID} not found for ${entry.id}`);
      reportEngineIssue(() => ({
        type: "mount",
        component: entry.component,
        source: entry.id,
        ref: mountID,
        message: `engine mount #${mountID} not found`,
        fallback: "server",
      }));
      return null;
    }
    return mount;
  }

  let monolithicVideoFeature;

  async function resolveVideoFeature() {
    if (ensureBootstrapFeature) {
      return ensureBootstrapFeature("video");
    }
    if (monolithicVideoFeature) return monolithicVideoFeature;
    const getFactory = () => window.__gosx_bootstrap_features?.video;
    if (!getFactory()) {
      const assets = window.__gosx.document?.get?.()?.assets?.runtime;
      const src = assets?.bootstrapFeatureVideoPath
        || gosxBasePathURL("/gosx/bootstrap-feature-video.js");
      await loadScriptTag(src, "feature-video", getFactory, assets?.bootstrapFeatureVideoIntegrity);
    }
    const factory = getFactory();
    if (typeof factory !== "function") return null;
    return monolithicVideoFeature ||= factory({
      sceneNumber, sceneBool, loadScriptTag,
      gosxReadSharedSignal, gosxNotifySharedSignal, gosxSubscribeSharedSignal,
    });
  }

  async function resolveMountedEngineFactory(entry, pending) {
    if (engineUsesGoWASMRuntime(entry)) {
      const mainThread = () => resolveGoWASMEngineFactory(entry, pending);
      if (entry.thread !== "worker") return mainThread();
      // Thread "worker": the host chunk starts a Worker and falls back to
      // mainThread, reporting why, when it cannot.
      try { if (typeof ensureBootstrapFeature === "function") await ensureBootstrapFeature("engine-worker"); } catch (_) {}
      const host = window.__gosx.engineWorker;
      return host ? host.resolve(entry, pending, mainThread) : mainThread();
    }
    if (entry.kind === "video") {
      const feature = await resolveVideoFeature();
      return { factory: feature?.createBuiltInVideoEngine, moduleRecord: null };
    }
    return { factory: resolveEngineFactory(entry), moduleRecord: null };
  }

  async function runEngineFactory(factory, ctx) {
    let result = factory(ctx);
    if (result && typeof result.then === "function") {
      result = await result;
    }
    return {
      context: ctx,
      handle: normalizeEngineHandle(result),
    };
  }

  function rememberMountedEngine(entry, mount, context, handle, moduleRecord, fallbackSnapshot) {
    if (window.__gosx && typeof window.__gosx.clearIssueState === "function") {
      window.__gosx.clearIssueState(mount);
    }
    activateInputProviders(entry);
    const record = {
      context,
      component: entry.component,
      kind: entry.kind,
      capabilities: capabilityList(entry),
      requiredCapabilities: context.requiredCapabilities,
      capabilityStatus: context.capabilityStatus,
      runtime: context.runtime,
      mount: mount,
      handle: handle,
      moduleRecord,
      fallbackSnapshot,
      disposed: false,
    };
    window.__gosx.engines.set(entry.id, record);
    if (moduleRecord) moduleRecord.mountedIDs.add(entry.id);
  }

  // A deferred engine has no mount promise until its gate fires.
  function startManifestEngine(entry, preflightError) {
    if ((!entry.deferUntilOpen && entry.deferUntil !== "visible") || preflightError) return mountEngine(entry, preflightError);
    const helper = window.__gosx?.deferredEngines ||
      (typeof installDeferredEngines === "function" ? installDeferredEngines() : null);
    if (helper) return helper.start(entry, mountEngine, resolveEngineMount,
      typeof ensureBootstrapFeature === "function" ? ensureBootstrapFeature : null);
    reportEngineIssue(() => ({type: "feature", ref: "deferred-engines", component: entry.component,
      source: entry.id, message: "Deferred engine support unavailable", fallback: "server"}));
    return null;
  }

  // The manifest of the most recent mountAllEngines call, kept for the
  // late-factory hook below. Bundles do not share the runtime's
  // pendingManifest closure variable, so this module records its own copy.
  let lastMountManifest = null;

  // A feature chunk can register its engine factory AFTER bootstrap already
  // tried to mount (a cold cache plus a slow network loses the race against
  // DOMContentLoaded). The post-init registrar in the bootstrap head calls
  // this hook after storing a late factory: mount every manifest engine of
  // that component that has no live record and no pending claim.
  // mountEngine owns takeover semantics (it revokes an existing record and
  // pending claim on entry), so a duplicate trigger converges to one
  // mounted engine. A stale manifest after navigation is harmless: the
  // entries' mounts are gone and mountEngine returns without them.
  window.__gosx_mount_late_engine_factory = function(name) {
    const manifest = lastMountManifest;
    if (!manifest || !Array.isArray(manifest.engines)) return;
    for (const entry of manifest.engines) {
      if (!entry || typeof entry !== "object") continue;
      if (engineExportName(entry) !== name) continue;
      const engineID = String(entry.id || "");
      if (!engineID) continue;
      if (window.__gosx.engines.has(engineID)) continue;
      if (pendingEngineRuntimes.has(engineID) || window.__gosx.deferredEngines?.has(engineID)) continue;
      const pending = startManifestEngine(entry, null);
      if (pending) pending.catch(function(err) {
        console.error("[gosx] late engine mount failed for " + engineID + ":", err);
      });
    }
  };

  async function mountAllEngines(manifest, reuseEngineIDs, isNavigationBootstrap) {
    window.__gosx.deferredEngines?.clear();
    lastMountManifest = manifest;
    if (!manifest.engines || manifest.engines.length === 0) return;
    // isNavigationBootstrap is true only when this bootstrap is running as
    // part of a soft navigation (see bootstrapPage/window.__gosx_reusable_engines).
    // It must come from the caller, computed from bootstrapPage's ORIGINAL
    // argument — reuseEngineIDs itself is always a real Set by the time it
    // reaches here (pendingEngineReuseIDs coerces a missing/non-Set argument
    // to an empty Set so downstream .has() calls never need a type check),
    // so a `reuseEngineIDs instanceof Set` check at this point is always
    // true, even on a genuine first page load. isNavigationBootstrap
    // therefore also gates the "engine-remounted" telemetry below: a
    // freshly mounted engine on the FIRST page load was never "re"-mounted.
    const reuseIDs = isNavigationBootstrap && reuseEngineIDs instanceof Set ? reuseEngineIDs : new Set();

    const invalidEntries = new Map();
    const seenIDs = new Set();
    for (const entry of manifest.engines) {
      if (!entry || typeof entry !== "object") continue;
      const engineID = String(entry.id || "").trim();
      if (seenIDs.has(engineID) && engineID) {
        invalidEntries.set(entry, goWASMEngineError(
          "go-wasm-engine-id-duplicate",
          "engine id is duplicated: " + engineID,
          entry,
        ));
        continue;
      }
      if (engineID) seenIDs.add(engineID);
      const validationError = validateGoWASMEngineEntry(entry, null);
      if (validationError) invalidEntries.set(entry, validationError);
    }

    const videoEngines = manifest.engines.filter(function(entry) {
      return entry && entry.kind === "video";
    });
    if (videoEngines.length > 1) {
      console.error("[gosx] only one video engine is supported per page");
      for (const entry of videoEngines.slice(1)) {
        reportEngineIssue(() => ({
          type: "mount",
          component: entry.component,
          source: entry.id,
          ref: entry.id,
          message: "only one video engine is supported per page",
          fallback: "server",
        }));
      }
    }

    const promises = manifest.engines.filter(function(entry) {
      return entry && typeof entry === "object" &&
        (entry.kind !== "video" || videoEngines.indexOf(entry) === 0);
    }).map(function(entry) {
      const engineID = String((entry && entry.id) || "");
      if (engineID && reuseIDs.has(engineID)) {
        // Carried across the navigation — window.__gosx_dispose_page already
        // skipped disposing it (and reported engine-reused-across-navigation)
        // and replaceBody moved its live mount element into the new body
        // unchanged, so there is nothing to (re)mount here.
        return Promise.resolve();
      }
      const preflightError = invalidEntries.get(entry) || null;
      const pending = startManifestEngine(entry, preflightError);
      if (!pending) return;
      const promise = pending.catch(function(e) {
        console.error(`[gosx] unexpected error mounting engine ${entry.id}:`, e);
      });
      if (isNavigationBootstrap && engineID) {
        promise.then(function() {
          if (typeof window.__gosx_emit === "function") {
            window.__gosx_emit("info", "engine", "engine-remounted", {
              engineID,
              component: String((entry && entry.component) || ""),
            });
          }
        });
      }
      return promise;
    });

    await Promise.all(promises);
  }
