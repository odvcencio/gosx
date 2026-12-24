// optional-chunks.ts — base-side entry points and demand loader for opt-in Scene3D chunks.
//
// Shader warm-up (pipeline-warmup.ts, Props.shaderWarmup), text atlases
// (text-atlas.ts, Props.textAtlases), and v0.70 Lazy WebGPU/world-stream
// chunks ship in their own chunks. The page advertises a chunk only when a
// scene opts in, and default scenes pay zero extra wire bytes or chunk loads.

interface SceneLazyChunkSpec {
  key: string;
  datasetKey: string;
  integrityKey: string;
  urlAttr: string;
  integrityAttr: string;
  apiKey: string;
  altApiKey?: string;
}

interface SceneLazyTelemetryEntry {
  key: string;
  status: "already-loaded" | "loaded" | "failed" | "missing-url";
  url: string;
  integrity: string;
  durationMs: number;
  dedupHits: number;
  error?: string;
}

interface SceneLazyLoadOptions {
  mount?: any;
  throwOnError?: boolean;
  resolveChunk?: (spec: SceneLazyChunkSpec) => { url?: string; integrity?: string } | string | null | undefined;
}

const lazyFlight: Record<string, Promise<any>> = Object.create(null);
const lazyRep: Record<string, boolean> = Object.create(null);
const lazyTel: Record<string, SceneLazyTelemetryEntry> = Object.create(null);
const lazyWait = new Map<string, Set<(api: any) => void>>();
const hasStr = (v: any) => typeof v === "string" && Boolean(v.trim());
const errMsg = (e: any) => String(e && e.message || e);

// A live binding can still be satisfied by a later mount after this load exhausts its retries.
function sceneOnChunkReady(key: string, bind: (api: any) => void) {
  const listeners = lazyWait.get(key) || new Set<(api: any) => void>();
  lazyWait.set(key, listeners);
  listeners.add(bind);
  sceneEnsureLazyChunkLoaded(key).catch(() => {});
  return () => {
    listeners.delete(bind);
    if (!listeners.size && lazyWait.get(key) === listeners) lazyWait.delete(key);
  };
}

function sceneNotifyChunkReady(key: string, api: any) {
  const listeners = lazyWait.get(key);
  lazyWait.delete(key);
  listeners?.forEach(bind => bind(api));
}

let lazyDup = 0;

function sceneLazyEnabled(val: any): boolean {
  return val === true || Boolean(val && typeof val === "object" && val.enabled === true);
}

function sceneHasPostEffectKind(list: any, kind: string): boolean {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    const fx = list[i];
    if (fx && typeof fx === "object" && typeof fx.kind === "string" && fx.kind.trim().toLowerCase() === kind && fx.enabled !== false) {
      return true;
    }
  }
  return false;
}

function sceneNodesOptIn(nodes: any, camel: string, kebab: string): boolean {
  if (!Array.isArray(nodes)) return false;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n && typeof n === "object" && (sceneLazyEnabled(n[camel]) || sceneLazyEnabled(n[kebab]))) return true;
  }
  return false;
}

function collectLazyFlagsFromSource(src: any, flags: Record<string, boolean>): void {
  if (!src || typeof src !== "object") return;
  const on = (k: string) => sceneLazyEnabled(src[k]);
  const fx = (k: string) => sceneHasPostEffectKind(src.postEffects, k) || sceneHasPostEffectKind(src.postFX, k);
  const nodes = (a: string, b: string) => on(a) || on(b) || sceneNodesOptIn(src.materials, a, b) || sceneNodesOptIn(src.objects, a, b);
  for (const [k, f] of [
    ["visBuffer", "visbuffer"], ["vsm", "vsm"], ["gpuDriven", "gpu-driven"],
    ["foliage", "foliage"], ["waterWakes", "water-wakes"], ["studioIBL", "studio-ibl"],
    ["planarReflector", "planar-reflector"],
  ] as const) if (on(k)) flags[f] = true;
  const visBuffer = src.visBuffer;
  if (on("swRaster") || sceneLazyEnabled(visBuffer?.hybridSW)) flags["sw-raster"] = flags.visbuffer = true;
  if (sceneLazyEnabled(visBuffer?.tileClassify)) flags["visbuffer-tile"] = true;
  if (on("radianceCascades") || sceneLazyEnabled(src.gi?.radianceCascades)) flags["radiance-cascades"] = true;
  if (on("optics") || src.toneMapping === "agx" || src.toneMapping === "pbr-neutral") flags["optics"] = true;
  if (on("taau") || fx("taau")) { flags["taau"] = true; flags["postfx-webgpu"] = true; }
  if (nodes("hairSSS", "hair-sss") || src.areaLights?.length > 0 ||
      (Array.isArray(src.lights) && src.lights.some((l: any) => l?.kind === "rect-area"))) flags["hair-sss"] = true;
  if (on("gpuBVH") || on("gpu-bvh")) flags["gpu-bvh"] = true;
  if (on("gi")) flags["gi"] = flags["gpu-bvh"] = true;
  for (const list of [src.materials, src.objects, src.models, src.instancedMeshes]) {
    if (Array.isArray(list) && list.some(m => hasStr(m?.neuralBRDF))) { flags["neural-ml"] = true; break; }
  }
  if ((Array.isArray(src.splats) && src.splats.some((s: any) => hasStr(s?.relight?.model))) ||
      (Array.isArray(src.nodes) && src.nodes.some((n: any) => hasStr(n?.splat?.relight?.model)))) flags["neural-ml"] = true;
  if (on("pathTracer") || on("pathtracer")) {
    flags["pathtracer"] = flags["gpu-bvh"] = true;
    const pt = src.pathTracer || src.pathtracer;
    if (pt.neuralDenoise === true && hasStr(pt.denoiseModel)) flags["neural-ml"] = true;
  }
  if (on("elioVFX") || on("elio-vfx") || sceneNodesOptIn(src.computeParticles, "elioVFX", "elio-vfx")) flags["elio-vfx"] = true;
  if (nodes("elioSynth", "elio-synth")) flags["elio-synth"] = true;
  if (on("worldStream") || on("world-stream") || on("floatingOrigin") || on("floating-origin")) flags["world-stream"] = true;
  if (on("pipelineIDBCache") || on("pipeline-idb-cache")) flags["pipeline-idb-cache"] = true;
  if (on("wboit") || ["wboit", "ssao", "gtao", "ssr", "taau"].some(fx)) flags["postfx-webgpu"] = true;
  if (on("selenaEffect") || on("selenaPostChain") || on("frameGraph")) flags["selena-effect"] = true;
}

// sceneDetectLazyChunks inspects a Props, SceneIR, or SceneRenderBundle
// object (including nested .environment and .scene.environment) and returns
// canonical chunk keys in dependency order. Returns [] for default scenes.
function sceneDetectLazyChunks(bundle: any): string[] {
  if (!bundle || typeof bundle !== "object") return [];
  const flags: Record<string, boolean> = Object.create(null);
  collectLazyFlagsFromSource(bundle, flags);
  if (bundle.environment) collectLazyFlagsFromSource(bundle.environment, flags);
  if (bundle.scene) {
    collectLazyFlagsFromSource(bundle.scene, flags);
    if (bundle.scene.environment) collectLazyFlagsFromSource(bundle.scene.environment, flags);
  }
  const keys = SCENE_LAZY_CHUNK_SPECS.filter(s => flags[s.key]).map(s => s.key);
  return keys.concat(Object.keys(flags).filter(k => flags[k] && !keys.includes(k)));
}

function findLazyChunkSpec(key: string): SceneLazyChunkSpec | null {
  const norm = typeof key === "string" ? key.trim().toLowerCase() : "";
  return SCENE_LAZY_CHUNK_SPECS.find(s => s.key === norm) || null;
}

function publishedLazyChunkAPI(spec: SceneLazyChunkSpec): any {
  if (typeof window === "undefined") return null;
  const win = window as any;
  return win[spec.apiKey] || (spec.altApiKey ? win[spec.altApiKey] : null) || null;
}

function resolveLazyChunkMeta(spec: SceneLazyChunkSpec, opts?: SceneLazyLoadOptions): { url: string; integrity: string } {
  if (opts && typeof opts.resolveChunk === "function") {
    const res = opts.resolveChunk(spec);
    if (typeof res === "string") return { url: res.trim(), integrity: "" };
    if (res && typeof res === "object") return { url: String(res.url || "").trim(), integrity: String(res.integrity || "").trim() };
  }
  try {
    const tag = typeof document !== "undefined" && (document.querySelector?.<HTMLScriptElement>('script[data-gosx-script="feature-scene3d"]') || document.querySelector?.<HTMLScriptElement>('script[data-gosx-script="bootstrap"]'));
    if (tag) {
      const url = tag.dataset?.[spec.datasetKey] || tag.getAttribute?.(spec.urlAttr) || "";
      const integrity = tag.dataset?.[spec.integrityKey] || tag.getAttribute?.(spec.integrityAttr) || "";
      if (url) return { url: String(url).trim(), integrity: String(integrity).trim() };
    }
  } catch (_e) {}
  // The post chain and the ocean were part of a renderer chunk, so they have a
  // default address like those chunks: a page that writes its own script tags
  // keeps its effects and its sea.
  return { url: ["webgpu-post", "webgl-ocean", "webgpu-ocean"].includes(spec.key) && !sceneHasChunkIndex() ? "/gosx/bootstrap-feature-scene3d-" + spec.key + ".js" : "", integrity: "" };
}

function sceneHasChunkIndex(): boolean {
  return typeof resolveSceneSubFeatureURL === "function" && Boolean(resolveSceneSubFeatureURL("gosxScene3dChunksUrl", ""));
}

function reportLazyChunkIssue(key: string, url: string, error: any): void {
  const name = "scene3d-" + key;
  if (lazyRep[name]) return;
  lazyRep[name] = true;
  const message = errMsg(error);
  if (typeof console !== "undefined") console.error?.("[gosx] " + message + (url ? " (" + url + ")" : ""));
  if (typeof window !== "undefined") {
    (window as any).__gosx?.reportIssue?.({ scope: "scene3d", type: "chunk", component: "GoSXScene3D", ref: name, source: url, message, error, fallback: "none" });
  }
}

function recordLazyTelemetry(entry: SceneLazyTelemetryEntry): void {
  const prev = lazyTel[entry.key];
  if (prev) entry.dedupHits += prev.dedupHits;
  lazyTel[entry.key] = entry;
}

const tel = (key: string, status: SceneLazyTelemetryEntry["status"], extra?: Partial<SceneLazyTelemetryEntry>) =>
  recordLazyTelemetry({ key, status, url: "", integrity: "", durationMs: 0, dedupHits: 0, ...extra });

// sceneEnsureLazyChunkLoaded demand-loads a single Lazy chunk URL with
// deduplicated in-flight promise coalescing, SRI integrity, and telemetry.
function sceneEnsureLazyChunkLoaded(key: string, opts?: SceneLazyLoadOptions): Promise<any> {
  const spec = findLazyChunkSpec(key);
  if (!spec) return Promise.reject(new Error("unknown Lazy chunk: " + String(key)));
  key = spec.key;
  const existing = publishedLazyChunkAPI(spec);
  if (existing) {
    sceneNotifyChunkReady(key, existing);
    tel(key, "already-loaded");
    return Promise.resolve({ key, api: existing, status: "already-loaded" });
  }
  const inflight = lazyFlight[key];
  if (inflight) {
    lazyDup++;
    if (lazyTel[key]) lazyTel[key]!.dedupHits++;
    return inflight;
  }

  let meta = resolveLazyChunkMeta(spec, opts);
  if (!meta.url && (opts?.resolveChunk || !sceneHasChunkIndex())) {
    const missingErr = new Error("scene3d-" + key + " chunk URL was not advertised");
    tel(key, "missing-url", { integrity: meta.integrity, error: missingErr.message });
    reportLazyChunkIssue(key, "", missingErr);
    return Promise.reject(missingErr);
  }

  const startMs = Date.now();
  function attempt(): Promise<any> {
    if (typeof document === "undefined" || !document.head) {
      return Promise.reject(new Error("document unavailable for loading scene3d-" + key));
    }
    return window.__gosx.host.scripts.load({
      src: meta.url, role: "feature-scene3d-" + key, async: false, integrity: meta.integrity, parent: document.head,
      nonce: typeof gosxApplyCurrentScriptNonce === "function" ? gosxApplyCurrentScriptNonce : undefined,
      timeoutMS: 15000,
      timeoutError() { return new Error("timed out loading scene3d-" + key); },
      failure() { return new Error("failed to load scene3d-" + key + " chunk"); },
      ready() {
        const api = publishedLazyChunkAPI(spec!);
        if (!api) throw new Error("scene3d-" + key + " did not publish " + spec!.apiKey);
        tel(key, "loaded", { ...meta, durationMs: Date.now() - startMs });
        return { key, api, ...meta, status: "loaded" };
      },
    });
  }

  async function load() {
    if (!meta.url) {
      const found = await sceneChunkAddress(key);
      if (!found) throw new Error("scene3d-" + key + " chunk URL was not advertised");
      meta = found;
    }
    const retries = ["webgpu-water", "webgpu-post", "webgpu-crowd", "webgl-ocean", "webgpu-ocean", "control-forms", "overlay-dom", "dom-regions", "text-atlas"].includes(key) ? 2 : 0;
    for (let n = 0; ; n++) {
      try { return await attempt(); }
      catch (error) {
        if (n >= retries) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * Math.pow(2, n)));
        const api = publishedLazyChunkAPI(spec!);
        if (api) return { key, api, status: "already-loaded" };
      }
    }
  }
  const promise = load().then(result => {
    delete lazyFlight[key];
    sceneNotifyChunkReady(key, result.api);
    return result;
  }).catch((err: any) => {
    delete lazyFlight[key];
    tel(key, "failed", { url: meta.url, integrity: meta.integrity, durationMs: Math.max(0, Date.now() - startMs), error: errMsg(err) });
    reportLazyChunkIssue(key, meta.url, err);
    return Promise.reject(err);
  });

  lazyFlight[key] = promise;
  return promise;
}

// sceneLoadLazyChunks inspects a SceneIR/SceneRenderBundle and demand-loads
// all required Lazy chunks. Returns immediately with empty lists on default scenes.
function sceneLoadLazyChunks(bundle: any, opts?: SceneLazyLoadOptions): Promise<{ requested: string[]; loaded: string[]; failed: Array<{ key: string; error: string }> }> {
  const requested = sceneDetectLazyChunks(bundle);
  if (requested.length === 0) {
    return Promise.resolve({ requested: [], loaded: [], failed: [] });
  }
  const loaded: string[] = [];
  const failed: Array<{ key: string; error: string }> = [];
  const tasks = requested.map((key) =>
    sceneEnsureLazyChunkLoaded(key, opts).then(
      () => { loaded.push(key); },
      (err: any) => { failed.push({ key, error: errMsg(err) }); }
    )
  );
  return Promise.all(tasks).then(() => {
    if (loaded.length > 0 && typeof CustomEvent === "function") opts?.mount?.dispatchEvent?.(new CustomEvent("gosx:scene3d:lazy-chunks-ready", { detail: { loaded, requested } }));
    if (opts && opts.throwOnError && failed.length > 0) {
      throw new Error("failed Lazy chunks: " + failed.map((f) => f.key + " (" + f.error + ")").join(", "));
    }
    return { requested, loaded, failed };
  });
}

function sceneGetLazyChunkTelemetry(): { dedupHits: number; entries: Record<string, SceneLazyTelemetryEntry> } {
  const entries: Record<string, SceneLazyTelemetryEntry> = {};
  for (const k of Object.keys(lazyTel)) entries[k] = { ...lazyTel[k] };
  return { dedupHits: lazyDup, entries };
}

// sceneShaderWarmupSpec is the scene's warm-up declaration. Props carry it flat
// (Props.shaderWarmup) or nested under the scene (props.scene.shaderWarmup); chunk
// selection, compute loading and frame dispatch all read it here. Props.pipelineWarmup
// alone needs the same chunk.
function sceneShaderWarmupSpec(props: any): any {
  return (props && (props.shaderWarmup || props.scene?.shaderWarmup || props.pipelineWarmup || props.scene?.pipelineWarmup)) || null;
}

// sceneShaderWarmupFrame returns this frame's warm-up bundle, or null. The
// chunk lowers materials with the base's material profile, passed in here.
function sceneShaderWarmupFrame(mount: any, props: any, renderer: any): any {
  const api: any = sceneShaderWarmupSpec(props) && (window as any).__gosx_scene3d_warmup_api;
  return api ? api.frame(mount, props, renderer, sceneObjectMaterialProfile) : null;
}

// sceneShaderWarmupSettle records a frame's outcome after render.
function sceneShaderWarmupSettle(meta: any, outcome: any): any {
  const api: any = meta && meta.warmup && (window as any).__gosx_scene3d_warmup_api;
  return api ? api.settle(meta, outcome) : outcome;
}

// sceneReleaseTextAtlases releases the atlas revisions a mount currently
// holds; the chunk forgets a revision when its last mount lets go.
function sceneReleaseTextAtlases(mount: any): void {
  sceneDropTextAtlases(mount);
  sceneReleaseXR(mount); // the mount's disposal path
}

function sceneDropTextAtlases(mount: any): void {
  (window as any).__gosx_scene3d_text_atlas_api?.release?.(mount);
}

// sceneRegisterXR gives a mount with props.xr its enter control, from the gated
// XR chunk. It runs with every frame's metadata and attaches once per mount;
// sceneReleaseXR removes the control when the mount is disposed.
function sceneRegisterXR(props: any, mount: any): void {
  if (!props?.xr || !mount || mount.__gosxScene3DXRRequested) return;
  mount.__gosxScene3DXRRequested = true;
  ensureSceneGatedFeatureLoaded("xr", "gosxScene3dXrUrl", "", true).then(function(api: any) {
    if (mount.__gosxScene3DXRRequested) api.attach(mount, props);
  }, function() {});
}

function sceneReleaseXR(mount: any): void {
  if (!mount) return;
  mount.__gosxScene3DXRRequested = false;
  (window as any).__gosx_scene3d_xr_api?.detach?.(mount);
}

// sceneRegisterTextAtlases draws the scene's atlases. Atlases that arrive in a
// later prop update load the chunk then and redraw the mount when it lands.
// The mount is forwarded so the chunk can refcount revisions per mount, and
// dropping the list releases the mount's revisions.
function sceneRegisterTextAtlases(props: any, mount: any): void {
  sceneRegisterXR(props, mount);
  const list = props && props.textAtlases;
  if (!Array.isArray(list) || !list.length) { sceneDropTextAtlases(mount); return; }
  const api: any = (window as any).__gosx_scene3d_text_atlas_api;
  if (api) return api.register(list, mount);
  ensureSceneGatedFeatureLoaded("text-atlas", "gosxScene3dTextAtlasUrl", "").then(function() {
    mount?.dispatchEvent?.(new CustomEvent("gosx:scene3d:program-ready"));
  }, function() {});
}

// sceneTextAtlasURL resolves a "gosx-text-atlas:" texture URL to its drawn
// image. An atlas that is not drawn yet resolves to "", so the renderer binds
// its placeholder instead of fetching the scheme URL. Other URLs pass through.
function sceneTextAtlasURL(url: any): any {
  if (typeof url !== "string" || url.indexOf("gosx-text-atlas:") !== 0) return url;
  const api: any = (window as any).__gosx_scene3d_text_atlas_api;
  return api ? api.url(url) : "";
}

// The lazy renderer chunks read the resolver and lazy chunk loader through the scene API.
const sceneApiRef = (window as any).__gosx_scene3d_api || ((window as any).__gosx_scene3d_api = {});
Object.assign(sceneApiRef, {
  sceneTextAtlasURL,
  detectLazyChunks: sceneDetectLazyChunks,
  loadLazyChunks: sceneLoadLazyChunks,
  ensureLazyChunkLoaded: sceneEnsureLazyChunkLoaded,
  getLazyChunkTelemetry: sceneGetLazyChunkTelemetry,
  lazyChunkSpecs: SCENE_LAZY_CHUNK_SPECS,
  applyScenePostUniformsCommand,
});

// Keep revisions in the base so invalidation works before the first HTML surface.
function sceneCreateHTMLTextureRevisions() {
  const scoped = new Map<string, number>();
  let global = 0;
  const styles = { revision: 0, css: "", sheetCount: 0, blockedSheets: 0,
    fontCSS: "", fontFaces: 0, fontBytes: 0, fontState: "idle", collected: false };
  const api = {
    schema: "gosx.scene3d.html.v1",
    invalidate(surfaceID?: string) {
      const key = typeof surfaceID === "string" ? surfaceID.trim() : "";
      if (key) scoped.set(key, (scoped.get(key) || 0) + 1);
      else global++;
      return true;
    },
    invalidateStyles() { styles.collected = false; styles.revision++; return true; },
    styleState() { return { revision: styles.revision, styleSheets: styles.sheetCount,
      blockedSheets: styles.blockedSheets, fontFaces: styles.fontFaces, fontBytes: styles.fontBytes, fontState: styles.fontState }; },
  };
  Object.defineProperty(window, "__gosx_scene3d_html", { configurable: true, value: api });
  return { styles, token: (id: string) => global + (scoped.get(id) || 0) };
}
const sceneHTMLRevisions = sceneApiRef.htmlTextureRevisions ||= sceneCreateHTMLTextureRevisions();

function sceneOverlayAPI(): any {
  const api = (window as any).__gosx_scene3d_overlay_dom_api;
  if (api && !api.renderSceneLabels) api.initialize({
    applyTextLayoutPresentation, clamp01, clearChildren, gosxTextLayoutRevision,
    layoutBrowserText, normalizeSceneHTMLMode, normalizeSceneHTMLPointerEvents,
    normalizeSceneLabelAlign, normalizeSceneLabelCollision, normalizeSceneLabelWhiteSpace,
    normalizeSceneSpriteFit, normalizeTextLayoutOverflow, sceneLabelLayoutCacheLimit,
    sceneNumber, sceneObjectDepthCenter, scenePointInPolygon, sceneProjectedObjectHull,
    sceneProjectedObjectSegments, sceneProjectedSegmentsBounds, sceneStateHTML, setAttrValue,
    setStyleValue, sceneHTMLRevisions,
  });
  return api;
}

function sceneMountOverlay(layer: any, requestRender: (reason: string) => void) {
  const labels = new Map(), sprites = new Map(), html = new Map(), layout = new Map();
  let textures: any, loading = false, disposed = false;
  return {
    render(bundle: any, width: number, height: number) {
      if (!textures && !(bundle?.labels?.length || bundle?.sprites?.length || bundle?.html?.length)) return;
      const api = sceneOverlayAPI();
      if (!api) {
        if (loading) return;
        loading = true;
        sceneEnsureLazyChunkLoaded("overlay-dom").then(() => {
          loading = false;
          if (!disposed) requestRender("overlay-dom");
        }, () => { loading = false; });
        return;
      }
      if (!textures) {
        textures = api.createSceneHTMLTextureState();
        textures.requestRender = requestRender;
      }
      api.renderSceneLabels(layer, bundle, layout, labels, width, height);
      api.renderSceneSprites(layer, bundle, sprites, width, height);
      api.renderSceneHTML(layer, bundle, html, width, height, textures);
    },
    settleUpload(src: any, loaded: any) { sceneOverlayAPI()?.settleSceneHTMLTextureUpload(textures, src, loaded); },
    pointer(bundle: any, detail: any) { sceneOverlayAPI()?.dispatchSceneHTMLTexturePointer(bundle, html, detail); },
    applyTextures(state: any) { sceneOverlayAPI()?.applySceneHTMLTextureRecordsToState(state, textures); },
    dispose() {
      disposed = true;
      sceneOverlayAPI()?.disposeSceneHTMLTextureState(textures);
    },
  };
}

// The outer props override SceneIR. An explicit empty array clears inherited bindings.
function sceneDOMRegionBindings(props: any) {
  return props?.scene3dBindings ?? props?.scene3dRules ?? props?.scene?.scene3dBindings ?? props?.scene?.scene3dRules;
}

function sceneLazyDOMRegionTracker(mount: any, canvas: any, state: any, render: any, props: any) {
  let tracker: any, loading = false, disposed = false;
  let effects = state.postEffects, bindings = sceneDOMRegionBindings(props);
  function activate() {
    if (disposed || tracker || !(bindings?.length || effects?.some((fx: any) => fx?.domRegions))) return;
    const api = (window as any).__gosx_scene3d_dom_regions_api;
    if (api) {
      tracker = api.createTracker(mount, canvas, state, render, applyScenePostUniformsCommand);
      tracker.configure(effects);
      tracker.configureBindings(bindings || []);
    } else if (!loading) {
      loading = true;
      sceneEnsureLazyChunkLoaded("dom-regions").then(() => { loading = false; activate(); }, () => { loading = false; });
    }
  }
  activate();
  return {
    configure(next: any) { effects = next; if (tracker) tracker.configure(next); else activate(); },
    configureBindings(next: any) { bindings = next; if (tracker) tracker.configureBindings(next); else activate(); },
    schedule() { if (tracker) tracker.schedule(); else activate(); },
    dispose() { disposed = true; tracker?.dispose(); },
  };
}
