// Offscreen rendering (Props.OffscreenWorker). The page keeps the scene, its
// controls, picking and DOM layers; a worker owns the canvas and runs the
// renderer. This file holds the page's decision and the hooks the worker calls
// after it loads the scene chunk.

// Declared here for the type checker: these live in the offscreen-worker-*.mts
// files, which the bundle concatenates into the same scope.
declare function createOffscreenWorkerRunner<TRenderer = unknown>(port: any, options: any): unknown;

const SCENE_WORKER_DATA_URL = "gosxScene3dOffscreenWorkerUrl";

// sceneOffscreenDOMNeed names the part of a scene whose renderer needs the page.
function sceneOffscreenDOMNeed(props: any): string {
  const scene = props.scene || props;
  const any = function(value: any) { return Array.isArray(value) ? value.length > 0 : Boolean(value); };
  if (any(scene.splats)) return "splats";
  if (any(props.textAtlases)) return "text-atlas";
  if (any(scene.waterSystems)) return "water";
  if (any(scene.deformables)) return "deformables";
  if (any(scene.html) && scene.html.some((entry: any) => /texture/.test(String(entry?.mode || "")))) return "html-texture";
  if (scenePostEffects(props).some((effect: any) => any(effect?.domRegions) || any(effect?.regions))) return "dom-regions";
  return "";
}

// sceneOffscreenWorkerPlan decides whether this mount renders in a worker, and
// if not, why. It waits for the WebGPU probe, which the worker choice needs;
// the page loads no renderer chunk when the worker takes the canvas.
async function sceneOffscreenWorkerPlan(props: any, capability: any): Promise<any> {
  if (props.offscreenWorker !== true && props.scene?.offscreenWorker !== true) return null;
  // The split runtime tags the scene chunk; a page on bootstrap.js tags that,
  // and the worker loads the scene chunk from its public path.
  const find = function(role: string) {
    return typeof document.querySelector === "function"
      ? document.querySelector('script[data-gosx-script="' + role + '"]') as HTMLScriptElement | null : null;
  };
  const chunk = find("feature-scene3d"), tag = chunk || find("bootstrap");
  const url = props.offscreenWorkerURL || resolveSceneSubFeatureURL(SCENE_WORKER_DATA_URL, "") ||
    window.__gosx_runtime_api?.scene3DOffscreenWorkerURL;
  if (url && window.__gosx_runtime_api) window.__gosx_runtime_api.scene3DOffscreenWorkerURL = url;
  const coreURL = chunk?.getAttribute("src") || "/gosx/bootstrap-feature-scene3d.js";
  const unavailable = function(reason: string) { return { backend: "", url: "", coreURL: "", dataset: {}, fallbackReason: reason }; };
  if (!url || typeof Worker === "undefined" || typeof HTMLCanvasElement === "undefined" ||
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== "function") {
    return unavailable("offscreen-worker-unavailable");
  }
  const need = sceneOffscreenDOMNeed(props);
  if (need) return unavailable("offscreen-worker-needs-dom: " + need);
  const preferWebGPU = sceneCapabilityWebGPUPreference(props, capability) === "prefer" && !sceneNeedsWebGLForWebGPUCoverage(props);
  const webgpu = preferWebGPU && sceneHasNavigatorWebGPU() && typeof window.__gosx_scene3d_webgpu_probe_ready === "function" &&
    Boolean(await window.__gosx_scene3d_webgpu_probe_ready());
  const verdict = chooseSceneBackend(sceneBackendCapsOf(props), {
    requireWebGL: sceneRequiresWebGL(props),
    forceWebGL: sceneForcesWebGL(props),
    preferCanvas: sceneBool(props.preferCanvas, false),
    preferWebGPU,
    offscreenWorker: true,
  }, { webgpu, webgl: true });
  const backend = verdict ? verdict.backend : (webgpu ? "webgpu-worker" : "webgl2-worker");
  if (backend !== "webgpu-worker" && backend !== "webgl2-worker") return unavailable("offscreen-worker-backend: " + backend);
  return { backend, url, coreURL, dataset: Object.assign({}, tag?.dataset), fallbackReason: "" };
}

// The options of the worker's "init" message.
function sceneOffscreenWorkerOptions(plan: any, props: any, capability: any) {
  return {
    backend: plan.backend,
    coreURL: plan.coreURL,
    dataset: plan.dataset,
    baseURL: document.baseURI,
    devicePixelRatio: Number(window.devicePixelRatio) || 1,
    props: JSON.parse(JSON.stringify(props)),
    capability: JSON.parse(JSON.stringify(capability)),
  };
}

// sceneLoadRendererFeatures loads the optional chunks a renderer draws with,
// on the page and in the worker alike. A scene draws without one that fails.
async function sceneLoadRendererFeatures(props: any): Promise<void> {
  const scene = props.scene || props;
  const warmupEffects = sceneShaderWarmupSpec(props)?.postEffects;
  const usesDepthFX = function(effect: any) {
    const kind = typeof effect === "string" ? effect : effect?.kind;
    return kind === "decals" || kind === "motionBlur";
  };
  const load = function(kind: string, key: string) {
    return Promise.resolve(ensureSceneGatedFeatureLoaded(kind, key, "")).catch(function() {});
  };
  await Promise.all([
    // Without the FFT chunk the renderer keeps the Gerstner ocean.
    (scene.environment?.ocean?.spectrum || (scene.computeGraphs || props.computeGraphs)?.length)
      ? load("ocean-fft", "gosxScene3dOceanFftUrl") : null,
    // Warmup may declare a depth effect before it appears in the live chain.
    (scenePostEffects(props).some(usesDepthFX) || (Array.isArray(warmupEffects) && warmupEffects.some(usesDepthFX)))
      ? load("depthfx", "gosxScene3dDepthfxUrl") : null,
  ]);
}

// The warm-up bundle carries the page's warm-up state (the mount element and
// renderer), which stays on the page.
const sceneWorkerWarmups = new WeakMap<object, any>();
function sceneWorkerWarmup(bundle: any) {
  if (!bundle) return bundle;
  let copy = sceneWorkerWarmups.get(bundle);
  if (!copy) sceneWorkerWarmups.set(bundle, copy = Object.assign({}, bundle, { warmupState: undefined }));
  return copy;
}

// sceneWorkerWarmupSettle settles the warm-up batch a worker frame drew. It
// reports true while another batch still has to be sent.
function sceneWorkerWarmupSettle(meta: any, outcome: string): boolean {
  const state = meta?.warmup?.warmupState;
  // Redraws of one frame report the same batch again.
  if (!state || state.currentBundle !== meta.warmup) return false;
  sceneShaderWarmupSettle(meta, outcome);
  return outcome === "submitted" && state.phase !== "ready";
}

// The page's side of a worker-owned canvas. A route that could not take the
// canvas reports why, and the mount draws on the main thread.
  function sceneCreateOffscreenWorkerRoute(canvas: any, selectedBackend: any, props: any, capability: any, createSceneMountCanvas: () => any): any {
    const plan = selectedBackend, backend = plan?.backend;
    const mainThreadBackend = backend === "webgpu-worker" ? "webgpu" : backend === "webgl2-worker" ? "webgl" : "main-thread";
    if (!plan || !plan.url) {
      return { canvas, worker: null, backend: "main-thread", fallbackReason: plan?.fallbackReason || "", ownsCanvas: false, failed: false, ready: Promise.resolve(false) };
    }
    let worker: any = null, resolveReady: (ready: boolean) => void = () => {}, resolveDisposed: (() => void) | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | null = null, disposeTimer: ReturnType<typeof setTimeout> | null = null;
    // One frame is in flight; a newer one waits and replaces any older wait.
    // Frames are encoded when posted, so the worker sees them in order.
    let inFlight: any = null, waiting: any = null, acked = 0;
    const encoder = createSceneMirrorEncoder();
    const route: any = { canvas, worker: null, backend, fallbackReason: "", ownsCanvas: false, failed: false, readyState: false, info: null, sequence: 0, ready: new Promise<boolean>(r => { resolveReady = r; }) };
    const finishReady = (ready: boolean): void => { if (readyTimer) clearTimeout(readyTimer); readyTimer = null; route.readyState = ready; resolveReady(ready); };
    const fail = (error: any): void => {
      if (route.failed) return;
      route.failed = true;
      route.fallbackReason = "offscreen-worker-error: " + String(error?.message || error || "unknown");
      console.warn("[gosx] Scene3D " + route.fallbackReason);
      finishReady(false);
      try { route.onFailure?.(); } catch (_e) {}
    };
    const post = (msg: any): boolean => { if (!route.readyState || route.failed) return false; try { worker.postMessage(msg); return true; } catch (e) { fail(e); return false; } };
    const postFrame = (frame: any): void => {
      inFlight = frame;
      try {
        const meta = Object.assign({}, frame.meta, { frameRenderer: undefined, warmup: sceneWorkerWarmup(frame.meta.warmup) });
        post({ type: "frame", sequence: frame.sequence, timestamp: frame.timestamp, payload: encoder.encode({ bundle: frame.bundle, viewport: frame.viewport, meta }) });
      } catch (e) { fail(e); }
    };
    const onMessage = (ev: any): void => {
      const m = ev?.data;
      if (m?.type === "ready") { route.info = m.info || null; finishReady(true); }
      else if (m?.type === "disposed") resolveDisposed?.();
      else if (m?.type === "error") fail(m.error);
      else if (m?.type === "frame-status") { if (inFlight?.sequence === m.sequence) route.onResult?.(m.result, inFlight); }
      else if (m?.type === "frame-ack" && inFlight?.sequence === m.sequence) {
        acked = m.sequence;
        if (m.result) route.onResult?.(m.result, inFlight);
        const next = waiting;
        waiting = null;
        if (next) postFrame(next);
      }
    };
    const onError = (ev: any): void => { ev?.preventDefault?.(); fail(ev?.error || new Error(ev?.message || "offscreen worker failed")); };
    route.dispose = (): Promise<void> => new Promise(resolve => {
      let settled = false; const finish = (): void => { if (settled) return; settled = true; if (disposeTimer) clearTimeout(disposeTimer); disposeTimer = null; resolveDisposed = null; resolve(); };
      resolveDisposed = finish; disposeTimer = setTimeout(finish, 500);
      try { worker.postMessage({ type: "control", command: "dispose" }); } catch (_e) { finish(); }
    });
    try {
      const WorkerCtor = typeof Worker === "undefined" ? null : Worker, transfer = canvas && canvas.transferControlToOffscreen;
      if (!WorkerCtor || typeof transfer !== "function") return { ...route, backend: mainThreadBackend, fallbackReason: "offscreen-worker-unavailable" };
      worker = new WorkerCtor(plan.url, { name: "gosx-scene3d-offscreen" }); route.worker = worker;
      worker.addEventListener("message", onMessage); worker.addEventListener("error", onError); worker.addEventListener("messageerror", onError);
      const offscreenCanvas = transfer.call(canvas); route.ownsCanvas = true; canvas.__gosxOffscreen = true;
      readyTimer = setTimeout(() => fail(new Error("offscreen worker ready timed out")), 15000);
      worker.postMessage({ type: "init", canvas: offscreenCanvas, options: sceneOffscreenWorkerOptions(plan, props, capability) }, [offscreenCanvas]);
      route.sendFrame = (frame: any): boolean => {
        if (!route.readyState || route.failed) return false;
        frame.sequence = ++route.sequence;
        if (inFlight && inFlight.sequence > acked) waiting = frame;
        else postFrame(frame);
        return true;
      };
      route.sendResize = (width: number, height: number, pixelRatio: number): boolean => post({ type: "resize", width, height, pixelRatio });
      route.sendInput = (event: string, payload: any): boolean => post({ type: "input", event, payload });
      route.sendControl = (command: string, payload: any): boolean => post({ type: "control", command, payload });
      return route;
    } catch (error) {
      finishReady(false);
      if (!route.ownsCanvas) { try { worker?.terminate(); } catch (_e) {} route.worker = null; }
      return { ...route, worker: route.worker, canvas: route.ownsCanvas ? createSceneMountCanvas() : canvas, ownsCanvas: false, backend: mainThreadBackend, fallbackReason: "offscreen-worker-init-failed: " + String((error as any)?.message || error) };
    }
  }

async function sceneDisposeOffscreenWorkerRoute(route: any, mount: any): Promise<void> {
  const worker = route.worker;
  if (!worker) return;
  try {
    if (typeof route.dispose === "function") await route.dispose();
    else worker.postMessage({ type: "control", command: "dispose" });
  } catch (_disposeError) {}
  try { worker.terminate?.(); } catch (_terminateError) {}
  if (mount.__gosxScene3DOffscreenWorker === worker) delete mount.__gosxScene3DOffscreenWorker;
  route.worker = null;
  route.ownsCanvas = false;
}

function sceneForwardWorkerInput(canvas: any, route: any) {
  for (const eventName of ["pointerdown", "pointermove", "pointerup", "wheel", "keydown", "keyup"]) {
    canvas.addEventListener(eventName, (event: any) => route.sendInput?.(eventName, {
      x: event.offsetX, y: event.offsetY, button: event.button, buttons: event.buttons,
      deltaX: event.deltaX, deltaY: event.deltaY, key: event.key, code: event.code,
    }));
  }
}

// The worker's renderer capabilities shape the bundle built on the page.
function sceneOffscreenRendererStandIn(route: any) {
  return Object.assign({
    type: "offscreen-worker",
    dispose() {},
    setLifecycle(state: any) { route.sendControl?.("lifecycle", state); },
    shaderPrograms: () => route.programs,
    settlesByResult: true, // the warm-up waits for results, not for a poll
  }, route.info || { kind: route.backend === "webgpu-worker" ? "webgpu" : "webgl" });
}

// ---- Worker side ----------------------------------------------------------

// A requested frame needs a recorder, and functions do not cross to a worker.
function sceneWorkerFrameMeta(meta: any, drawn: Set<string>) {
  const request = meta?.frameRequest;
  if (!request) return meta;
  return Object.assign({}, meta, { frameRequest: Object.assign({}, request, {
    drawn, record(id: string) { if (request.expected.has(id)) drawn.add(id); },
  }) });
}

// sceneWorkerCanvas gives a transferred canvas the element members renderers read.
function sceneWorkerCanvas(canvas: any) {
  const attributes: Record<string, string> = Object.create(null);
  const css = function(key: "width" | "height") { return canvas.__gosxCSS?.[key] || canvas[key]; };
  Object.assign(canvas, {
    style: {}, dataset: {}, parentNode: null, parentElement: null,
    setAttribute(name: string, value: any) { attributes[name] = String(value); },
    getAttribute(name: string) { return name in attributes ? attributes[name] : null; },
    hasAttribute(name: string) { return name in attributes; },
    removeAttribute(name: string) { delete attributes[name]; },
    getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, width: css("width"), height: css("height") }; },
  });
  Object.defineProperty(canvas, "clientWidth", { configurable: true, get: () => css("width") });
  Object.defineProperty(canvas, "clientHeight", { configurable: true, get: () => css("height") });
  return canvas;
}

async function sceneCreateWorkerHost(target: any, options: any, port: any) {
  const props = options.props || {}, capability = options.capability || {};
  const webgpu = options.backend === "webgpu-worker";
  const canvas = sceneWorkerCanvas(target);
  if (webgpu) {
    if (!await ensurePreferredWebGPUBackend(props, capability)) throw new Error("WebGPU is unavailable in the worker");
  } else {
    await ensureWebGLFeatureLoaded();
  }
  await settleSceneDecompressFeature(props);
  await settleSceneIBLFeature(props);
  await sceneLoadRendererFeatures(props);
  await sceneLoadLazyChunks(props, { mount: canvas });
  const renderProps = webgpu ? props : Object.assign({}, props, { forceWebGL: true });
  const created = createSceneRenderer(canvas, renderProps, capability);
  const renderer = created?.renderer;
  if (!renderer || renderer.kind !== (webgpu ? "webgpu" : "webgl")) {
    renderer?.dispose?.();
    throw new Error("the worker could not create a " + (webgpu ? "WebGPU" : "WebGL2") + " renderer" +
      (created?.fallbackReason ? ": " + created.fallbackReason : ""));
  }

  let last: any = null, redraw: any = null, disposed = false, sequence = 0;
  let active = true, latest: any = null;
  const timing = { frameIntervalMS: 0, submitAtMS: 0, cpuSubmitMS: 0 };
  const fail = function(phase: string, message: string) {
    port.post({ type: "error", phase, error: { name: "Error", message } });
  };
  canvas.addEventListener?.("webglcontextlost", function() { fail("context", "WebGL context lost in the worker"); });
  // A still scene draws no further frame that could notice a lost device.
  if (webgpu) {
    (window as any).__gosx_scene3d_webgpu_probe?.()?.device?.lost?.then(function() {
      if (!disposed) fail("device", "webgpu-device-lost");
    });
  }

  // A frame that is not submitted yet (pipelines compiling), or that drew with
  // resources still loading, is drawn again here: the page may be idle.
  function draw() {
    const { bundle, viewport } = last;
    const drawn = new Set<string>(), meta = sceneWorkerFrameMeta(last.meta, drawn);
    requestSceneComputeFeatureIfNeeded(bundle);
    canvas.__gosxCSS = { width: viewport.cssWidth, height: viewport.cssHeight };
    if (canvas.width !== viewport.pixelWidth) canvas.width = viewport.pixelWidth;
    if (canvas.height !== viewport.pixelHeight) canvas.height = viewport.pixelHeight;
    const outcome = sceneRenderWithTiming(renderer, bundle, viewport, meta, timing);
    const state = renderer.diagnostics?.();
    const failure = renderer.getFailureReason?.() || state?.pipelineCoreError ||
      (state?.deviceLost ? "webgpu-device-lost" : state?.initFailed ? "webgpu-init-failed" :
        outcome === "failed" ? "the renderer could not draw a frame" : "");
    if (failure) throw new Error(String(failure));
    const readings = sceneResourceReadings(renderer, {});
    // A submitted preview lets the refinements start, as it does on the page.
    if (outcome === "submitted" && readings.refinements && readings.pending === readings.refinements) {
      renderer.startTextureRefinements?.();
    }
    return {
      outcome, pending: readings.pending, failed: readings.failed, refinements: readings.refinements,
      programs: renderer.shaderPrograms?.(), drawn: meta?.frameRequest ? Array.from(drawn) : undefined,
    };
  }

  function settle(result: any) {
    latest = result;
    if (disposed || !active || redraw !== null || (result.outcome !== "pending" && !result.pending)) return;
    // Refinements arrive over the network: watch for one instead of redrawing.
    const watch = result.outcome === "submitted" && result.refinements > 0 && result.pending === result.refinements;
    redraw = setTimeout(function() {
      redraw = null;
      if (disposed || !active) return;
      try {
        if (watch) {
          const now = sceneResourceReadings(renderer, {});
          if (now.pending === result.pending && now.failed === result.failed) { settle(result); return; }
        }
        const next = draw();
        port.post({ type: "frame-status", sequence, result: next });
        settle(next);
      } catch (error: any) {
        fail("frame", String(error?.message || error));
      }
    }, watch ? 100 : 16);
  }

  // A command can switch a setting on in a later frame. Its chunk has to load
  // in this worker, and a still scene is drawn again when it arrives.
  const late: any = {};
  const loadEnvironmentChunks = sceneEnvironmentChunkLoader(late, canvas, function() {
    if (disposed || !active) return;
    try {
      const next = draw();
      port.post({ type: "frame-status", sequence, result: next });
      settle(next);
    } catch (error: any) {
      fail("frame", String(error?.message || error));
    }
  });

  return {
    readyInfo: {
      kind: renderer.kind,
      supportsRetainedGeometry: renderer.supportsRetainedGeometry === true,
      supportsWorldBakedAttributeViews: renderer.supportsWorldBakedAttributeViews === true,
      supportsRigidImportedBatches: renderer.supportsRigidImportedBatches === true,
    },
    async render(frame: any) {
      const first = !last;
      last = port.decoder.decode(frame.payload);
      sequence = frame.sequence;
      // Compute and terrain chunks land before the frame that needs them.
      await settleSceneComputeFeature(last.bundle, props);
      late.environment = last.bundle.environment;
      loadEnvironmentChunks();
      if (first) renderer.prepareFirstFrame?.(last.bundle, last.viewport, sceneWorkerFrameMeta(last.meta, new Set()));
      const result = draw();
      settle(result);
      return result;
    },
    control(command: string, payload: any) {
      if (command !== "lifecycle") return;
      renderer.setLifecycle?.(payload);
      active = payload?.active !== false;
      // A hidden page gets no redraws; resume where they stopped.
      if (!active) { if (redraw !== null) clearTimeout(redraw); redraw = null; }
      else if (latest) settle(latest);
    },
    dispose() {
      disposed = true;
      if (redraw !== null) clearTimeout(redraw);
      renderer.dispose?.();
    },
  };
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_worker_host = { create: sceneCreateWorkerHost, createDecoder: createSceneMirrorDecoder };
}
