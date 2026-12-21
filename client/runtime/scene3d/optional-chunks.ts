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

const sceneLazyChunkSpecs: readonly SceneLazyChunkSpec[] = [...SCENE_LAZY_CHUNK_SPECS,
  { key: "gpu-driven", datasetKey: "gosxScene3dGpuDrivenUrl", integrityKey: "gosxScene3dGpuDrivenIntegrity", urlAttr: "data-gosx-scene3d-gpu-driven-url", integrityAttr: "data-gosx-scene3d-gpu-driven-integrity", apiKey: "__gosx_scene3d_gpu_driven_api" },
  { key: "foliage", datasetKey: "gosxScene3dFoliageUrl", integrityKey: "gosxScene3dFoliageIntegrity", urlAttr: "data-gosx-scene3d-foliage-url", integrityAttr: "data-gosx-scene3d-foliage-integrity", apiKey: "__gosx_scene3d_foliage_api" },
  { key: "water-wakes", datasetKey: "gosxScene3dWaterWakesUrl", integrityKey: "gosxScene3dWaterWakesIntegrity", urlAttr: "data-gosx-scene3d-water-wakes-url", integrityAttr: "data-gosx-scene3d-water-wakes-integrity", apiKey: "__gosx_scene3d_water_wakes_api" },
].filter((spec, index, all) => all.findIndex(candidate => candidate.key === spec.key) === index);

const sceneLazyInFlight: Record<string, Promise<any>> = Object.create(null);
const sceneLazyReported: Record<string, boolean> = Object.create(null);
const sceneLazyTelemetryEntries: Record<string, SceneLazyTelemetryEntry> = Object.create(null);
const sceneLazyReady = new Map<string, Set<(api: any) => void>>();

// A live binding can still be satisfied by a later mount after this load exhausts its retries.
function sceneOnChunkReady(key: string, bind: (api: any) => void) {
  const listeners = sceneLazyReady.get(key) || new Set<(api: any) => void>();
  sceneLazyReady.set(key, listeners);
  listeners.add(bind);
  sceneEnsureLazyChunkLoaded(key).catch(() => {});
  return () => {
    listeners.delete(bind);
    if (!listeners.size && sceneLazyReady.get(key) === listeners) sceneLazyReady.delete(key);
  };
}

function sceneNotifyChunkReady(key: string, api: any) {
  const listeners = sceneLazyReady.get(key);
  sceneLazyReady.delete(key);
  listeners?.forEach(bind => bind(api));
}

let sceneLazyDedupHits = 0;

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
  if (on("visBuffer")) flags["visbuffer"] = true;
  const visBuffer = src.visBuffer;
  if (on("swRaster") || sceneLazyEnabled(visBuffer?.hybridSW)) flags["sw-raster"] = true;
  if (sceneLazyEnabled(visBuffer?.tileClassify)) flags["visbuffer-tile"] = true;
  if (on("radianceCascades") || sceneLazyEnabled(src.gi?.radianceCascades)) flags["radiance-cascades"] = true;
  if (on("optics") || src.toneMapping === "agx" || src.toneMapping === "pbr-neutral") flags["optics"] = true;
  if (on("vsm")) flags["vsm"] = true;
  if (on("taau") || fx("taau")) { flags["taau"] = true; flags["postfx-webgpu"] = true; }
  if (nodes("hairSSS", "hair-sss") || src.areaLights?.length > 0 ||
      (Array.isArray(src.lights) && src.lights.some((light: any) => light?.kind === "rect-area"))) flags["hair-sss"] = true;
  if (on("gpuBVH") || on("gpu-bvh")) flags["gpu-bvh"] = true;
  if (on("gi")) flags["gi"] = flags["gpu-bvh"] = true;
  for (const list of [src.materials, src.objects, src.models, src.instancedMeshes]) {
    if (Array.isArray(list) && list.some(m => typeof m?.neuralBRDF === "string" && m.neuralBRDF.trim())) {
      flags["neural-ml"] = true;
      break;
    }
  }
  if ((Array.isArray(src.splats) && src.splats.some((s: any) => typeof s?.relight?.model === "string" && s.relight.model.trim())) ||
      (Array.isArray(src.nodes) && src.nodes.some((n: any) => typeof n?.splat?.relight?.model === "string" && n.splat.relight.model.trim()))) flags["neural-ml"] = true;
  if (on("pathTracer") || on("pathtracer")) {
    flags["pathtracer"] = flags["gpu-bvh"] = true;
    const pt = src.pathTracer || src.pathtracer;
    if (pt.neuralDenoise === true && typeof pt.denoiseModel === "string" && pt.denoiseModel.trim()) flags["neural-ml"] = true;
  }
  if (on("elioVFX") || on("elio-vfx") || sceneNodesOptIn(src.computeParticles, "elioVFX", "elio-vfx")) flags["elio-vfx"] = true;
  if (nodes("elioSynth", "elio-synth")) flags["elio-synth"] = true;
  if (on("worldStream") || on("world-stream") || on("floatingOrigin") || on("floating-origin")) flags["world-stream"] = true;
  if (on("pipelineIDBCache") || on("pipeline-idb-cache")) flags["pipeline-idb-cache"] = true;
  if (on("wboit") || ["wboit", "gtao", "ssr", "taau"].some(fx)) flags["postfx-webgpu"] = true;
  if (on("gpuDriven")) flags["gpu-driven"] = true;
  if (on("foliage")) flags["foliage"] = true;
  if (on("waterWakes")) flags["water-wakes"] = true;
  if (on("studioIBL")) flags["studio-ibl"] = true;
  if (on("planarReflector")) flags["planar-reflector"] = true;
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
  const keys = sceneLazyChunkSpecs.filter(s => flags[s.key]).map(s => s.key);
  return keys.concat(Object.keys(flags).filter(k => flags[k] && !keys.includes(k)));
}

function findLazyChunkSpec(key: string): SceneLazyChunkSpec | null {
  const norm = typeof key === "string" ? key.trim().toLowerCase() : "";
  return sceneLazyChunkSpecs.find(s => s.key === norm) || null;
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
      return { url: String(url).trim(), integrity: String(integrity).trim() };
    }
  } catch (_e) {}
  return { url: "", integrity: "" };
}

function reportLazyChunkIssue(key: string, url: string, error: any): void {
  const name = "scene3d-" + key;
  if (sceneLazyReported[name]) return;
  sceneLazyReported[name] = true;
  const message = String(error && error.message || error);
  if (typeof console !== "undefined") console.error?.("[gosx] " + message + (url ? " (" + url + ")" : ""));
  if (typeof window !== "undefined") {
    (window as any).__gosx?.reportIssue?.({ scope: "scene3d", type: "chunk", component: "GoSXScene3D", ref: name, source: url, message, error, fallback: "none" });
  }
}

function recordLazyTelemetry(entry: SceneLazyTelemetryEntry): void {
  const prev = sceneLazyTelemetryEntries[entry.key];
  if (prev) entry.dedupHits += prev.dedupHits;
  sceneLazyTelemetryEntries[entry.key] = entry;
}

// sceneEnsureLazyChunkLoaded demand-loads a single Lazy chunk URL with
// deduplicated in-flight promise coalescing, SRI integrity, and telemetry.
function sceneEnsureLazyChunkLoaded(key: string, opts?: SceneLazyLoadOptions): Promise<any> {
  const spec = findLazyChunkSpec(key);
  if (!spec) {
    return Promise.reject(new Error("unknown Lazy chunk: " + String(key)));
  }
  key = spec.key;
  const existing = publishedLazyChunkAPI(spec);
  if (existing) {
    sceneNotifyChunkReady(key, existing);
    recordLazyTelemetry({ key: spec.key, status: "already-loaded", url: "", integrity: "", durationMs: 0, dedupHits: 0 });
    return Promise.resolve({ key: spec.key, api: existing, status: "already-loaded" });
  }
  const inflight = sceneLazyInFlight[spec.key];
  if (inflight) {
    sceneLazyDedupHits++;
    if (sceneLazyTelemetryEntries[spec.key]) sceneLazyTelemetryEntries[spec.key]!.dedupHits++;
    return inflight;
  }

  const meta = resolveLazyChunkMeta(spec, opts);
  if (!meta.url) {
    const missingErr = new Error("scene3d-" + spec.key + " chunk URL was not advertised");
    recordLazyTelemetry({ key: spec.key, status: "missing-url", url: "", integrity: meta.integrity, durationMs: 0, dedupHits: 0, error: missingErr.message });
    reportLazyChunkIssue(spec.key, "", missingErr);
    return Promise.reject(missingErr);
  }

  const startMs = Date.now();
  function attempt(): Promise<any> {
    if (typeof document === "undefined" || !document.head) {
      return Promise.reject(new Error("document unavailable for loading scene3d-" + spec!.key));
    }
    return window.__gosx.host.scripts.load({
      src: meta.url, role: "feature-scene3d-" + key, async: false, integrity: meta.integrity, parent: document.head,
      nonce: typeof gosxApplyCurrentScriptNonce === "function" ? gosxApplyCurrentScriptNonce : undefined,
      timeoutMS: 15000,
      timeoutError() { return new Error("timed out loading scene3d-" + key); },
      failure() { return new Error("failed to load scene3d-" + key + " chunk"); },
      ready() {
        if (!publishedLazyChunkAPI(spec!)) throw new Error("scene3d-" + key + " did not publish " + spec!.apiKey);
        recordLazyTelemetry({ key, status: "loaded", ...meta, durationMs: Date.now() - startMs, dedupHits: 0 });
        return { key, api: publishedLazyChunkAPI(spec!), ...meta, status: "loaded" };
      },
    });
  }

  async function load() {
    const retries = ["webgpu-water", "webgpu-crowd", "control-forms", "overlay-dom", "dom-regions", "text-atlas"].includes(key) ? 2 : 0;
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
    delete sceneLazyInFlight[key];
    sceneNotifyChunkReady(key, result.api);
    return result;
  }).catch((err: any) => {
    delete sceneLazyInFlight[spec.key];
    const msg = String(err && err.message || err);
    recordLazyTelemetry({ key: spec.key, status: "failed", url: meta.url, integrity: meta.integrity, durationMs: Math.max(0, Date.now() - startMs), dedupHits: 0, error: msg });
    reportLazyChunkIssue(spec.key, meta.url, err);
    return Promise.reject(err);
  });

  sceneLazyInFlight[spec.key] = promise;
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
      (err: any) => { failed.push({ key, error: String(err && err.message || err) }); }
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
  const keys = Object.keys(sceneLazyTelemetryEntries);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    entries[k] = { ...sceneLazyTelemetryEntries[k] };
  }
  return { dedupHits: sceneLazyDedupHits, entries };
}

// sceneShaderWarmupSpec is the scene's warm-up declaration. Props carry it flat
// (Props.shaderWarmup) or nested under the scene (props.scene.shaderWarmup); chunk
// selection, compute loading and frame dispatch all read it here.
function sceneShaderWarmupSpec(props: any): any {
  return (props && (props.shaderWarmup || (props.scene && props.scene.shaderWarmup))) || null;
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
  (window as any).__gosx_scene3d_text_atlas_api?.release?.(mount);
}

// sceneRegisterTextAtlases draws the scene's atlases. Atlases that arrive in a
// later prop update load the chunk then and redraw the mount when it lands.
// The mount is forwarded so the chunk can refcount revisions per mount, and
// dropping the list releases the mount's revisions.
function sceneRegisterTextAtlases(props: any, mount: any): void {
  const list = props && props.textAtlases;
  if (!Array.isArray(list) || !list.length) { sceneReleaseTextAtlases(mount); return; }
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
sceneApiRef.sceneTextAtlasURL = sceneTextAtlasURL;
sceneApiRef.detectLazyChunks = sceneDetectLazyChunks;
sceneApiRef.loadLazyChunks = sceneLoadLazyChunks;
sceneApiRef.ensureLazyChunkLoaded = sceneEnsureLazyChunkLoaded;
sceneApiRef.getLazyChunkTelemetry = sceneGetLazyChunkTelemetry;
sceneApiRef.lazyChunkSpecs = sceneLazyChunkSpecs;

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
sceneApiRef.applyScenePostUniformsCommand = applyScenePostUniformsCommand;
