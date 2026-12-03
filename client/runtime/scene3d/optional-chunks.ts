// optional-chunks.ts — base-side entry points and demand loader for opt-in Scene3D chunks.
//
// Shader warm-up (pipeline-warmup.ts, Props.shaderWarmup), text atlases
// (text-atlas.ts, Props.textAtlases), and v0.70 Moonshot WebGPU/world-stream
// chunks ship in their own chunks. The page advertises a chunk only when a
// scene opts in, and default scenes pay zero extra wire bytes or chunk loads.

interface SceneMoonshotChunkSpec {
  key: string;
  datasetKey: string;
  integrityKey: string;
  urlAttr: string;
  integrityAttr: string;
  apiKey: string;
  altApiKey?: string;
}

interface SceneMoonshotTelemetryEntry {
  key: string;
  status: "already-loaded" | "loaded" | "failed" | "missing-url";
  url: string;
  integrity: string;
  durationMs: number;
  dedupHits: number;
  error?: string;
}

interface SceneMoonshotLoadOptions {
  mount?: any;
  throwOnError?: boolean;
  resolveChunk?: (spec: SceneMoonshotChunkSpec) => { url?: string; integrity?: string } | string | null | undefined;
}

function sceneChunkSpec(key: string, api = key.replace(/-/g, "_"), altApiKey?: string): SceneMoonshotChunkSpec {
  const dataset = "gosxScene3d" + key.replace(/(?:^|-)([a-z])/g, (_, ch: string) => ch.toUpperCase());
  const attr = "data-gosx-scene3d-" + key;
  return { key, datasetKey: dataset + "Url", integrityKey: dataset + "Integrity",
    urlAttr: attr + "-url", integrityAttr: attr + "-integrity", apiKey: "__gosx_scene3d_" + api + "_api",
    ...(altApiKey ? { altApiKey } : {}) };
}

const SCENE_MOONSHOT_CHUNK_SPECS: readonly SceneMoonshotChunkSpec[] = [
  sceneChunkSpec("webgpu-water"),
  sceneChunkSpec("webgpu-crowd"),
  sceneChunkSpec("model-hydration"),
  sceneChunkSpec("control-forms"),
  sceneChunkSpec("overlay-dom"),
  sceneChunkSpec("dom-regions"),
  sceneChunkSpec("visbuffer", "visbuffer_wgpu"),
  sceneChunkSpec("vsm", "vsm_wgpu"),
  sceneChunkSpec("taau", "taau_wgpu"),
  sceneChunkSpec("hair-sss", "hair_sss_wgpu"),
  sceneChunkSpec("gpu-bvh", "bvh_wgpu"),
  sceneChunkSpec("gi", "gi_wgpu"),
  sceneChunkSpec("pathtracer", "pathtracer_wgpu"),
  sceneChunkSpec("elio-vfx"),
  sceneChunkSpec("elio-synth"),
  sceneChunkSpec("world-stream", "world_stream", "__gosx_scene3d_floating_origin_api"),
  sceneChunkSpec("pipeline-idb-cache"),
  sceneChunkSpec("postfx-webgpu"),
];

const sceneMoonshotInFlight: Record<string, Promise<any>> = Object.create(null);
const sceneMoonshotReported: Record<string, boolean> = Object.create(null);
const sceneMoonshotTelemetryEntries: Record<string, SceneMoonshotTelemetryEntry> = Object.create(null);
const sceneMoonshotReady = new Map<string, Set<(api: any) => void>>();

// A live binding can still be satisfied by a later mount after this load exhausts its retries.
function sceneOnChunkReady(key: string, bind: (api: any) => void) {
  const listeners = sceneMoonshotReady.get(key) || new Set<(api: any) => void>();
  sceneMoonshotReady.set(key, listeners);
  listeners.add(bind);
  sceneEnsureMoonshotChunkLoaded(key).catch(() => {});
  return () => {
    listeners.delete(bind);
    if (!listeners.size && sceneMoonshotReady.get(key) === listeners) sceneMoonshotReady.delete(key);
  };
}

function sceneNotifyChunkReady(key: string, api: any) {
  const listeners = sceneMoonshotReady.get(key);
  sceneMoonshotReady.delete(key);
  listeners?.forEach(bind => bind(api));
}

let sceneMoonshotDedupHits = 0;

function sceneMoonshotEnabled(val: any): boolean {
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
    if (n && typeof n === "object" && (sceneMoonshotEnabled(n[camel]) || sceneMoonshotEnabled(n[kebab]))) return true;
  }
  return false;
}

function collectMoonshotFlagsFromSource(src: any, flags: Record<string, boolean>): void {
  if (!src || typeof src !== "object") return;
  if (sceneMoonshotEnabled(src.visBuffer)) flags["visbuffer"] = true;
  if (sceneMoonshotEnabled(src.vsm)) flags["vsm"] = true;
  if (sceneMoonshotEnabled(src.taau) || sceneHasPostEffectKind(src.postEffects, "taau") || sceneHasPostEffectKind(src.postFX, "taau")) flags["taau"] = true;
  if (sceneMoonshotEnabled(src.hairSSS) || sceneMoonshotEnabled(src["hair-sss"]) || (Array.isArray(src.areaLights) && src.areaLights.length > 0) || sceneNodesOptIn(src.materials, "hairSSS", "hair-sss") || sceneNodesOptIn(src.objects, "hairSSS", "hair-sss")) flags["hair-sss"] = true;
  if (sceneMoonshotEnabled(src.gpuBVH) || sceneMoonshotEnabled(src["gpu-bvh"])) flags["gpu-bvh"] = true;
  if (sceneMoonshotEnabled(src.gi)) { flags["gi"] = true; flags["gpu-bvh"] = true; }
  if (sceneMoonshotEnabled(src.pathTracer) || sceneMoonshotEnabled(src.pathtracer)) { flags["pathtracer"] = true; flags["gpu-bvh"] = true; }
  if (sceneMoonshotEnabled(src.elioVFX) || sceneMoonshotEnabled(src["elio-vfx"]) || sceneNodesOptIn(src.computeParticles, "elioVFX", "elio-vfx")) flags["elio-vfx"] = true;
  if (sceneMoonshotEnabled(src.elioSynth) || sceneMoonshotEnabled(src["elio-synth"]) || sceneNodesOptIn(src.materials, "elioSynth", "elio-synth") || sceneNodesOptIn(src.objects, "elioSynth", "elio-synth")) flags["elio-synth"] = true;
  if (sceneMoonshotEnabled(src.worldStream) || sceneMoonshotEnabled(src["world-stream"]) || sceneMoonshotEnabled(src.floatingOrigin) || sceneMoonshotEnabled(src["floating-origin"])) flags["world-stream"] = true;
  if (sceneMoonshotEnabled(src.pipelineIDBCache) || sceneMoonshotEnabled(src["pipeline-idb-cache"])) flags["pipeline-idb-cache"] = true;
  if (sceneHasPostEffectKind(src.postEffects, "wboit") || sceneHasPostEffectKind(src.postFX, "wboit")) flags["postfx-webgpu"] = true;
}

// sceneDetectMoonshotChunks inspects a Props, SceneIR, or SceneRenderBundle
// object (including nested .environment and .scene.environment) and returns
// canonical chunk keys in dependency order. Returns [] for default scenes.
function sceneDetectMoonshotChunks(bundle: any): string[] {
  if (!bundle || typeof bundle !== "object") return [];
  const flags: Record<string, boolean> = Object.create(null);
  collectMoonshotFlagsFromSource(bundle, flags);
  if (bundle.environment) collectMoonshotFlagsFromSource(bundle.environment, flags);
  if (bundle.scene) {
    collectMoonshotFlagsFromSource(bundle.scene, flags);
    if (bundle.scene.environment) collectMoonshotFlagsFromSource(bundle.scene.environment, flags);
  }
  const out: string[] = [];
  for (let i = 0; i < SCENE_MOONSHOT_CHUNK_SPECS.length; i++) {
    const key = SCENE_MOONSHOT_CHUNK_SPECS[i]!.key;
    if (flags[key]) out.push(key);
  }
  return out;
}

function findMoonshotChunkSpec(key: string): SceneMoonshotChunkSpec | null {
  const norm = typeof key === "string" ? key.trim().toLowerCase() : "";
  for (let i = 0; i < SCENE_MOONSHOT_CHUNK_SPECS.length; i++) {
    if (SCENE_MOONSHOT_CHUNK_SPECS[i]!.key === norm) return SCENE_MOONSHOT_CHUNK_SPECS[i]!;
  }
  return null;
}

function publishedMoonshotChunkAPI(spec: SceneMoonshotChunkSpec): any {
  if (typeof window === "undefined") return null;
  const win = window as any;
  return win[spec.apiKey] || (spec.altApiKey ? win[spec.altApiKey] : null) || null;
}

function resolveMoonshotChunkMeta(spec: SceneMoonshotChunkSpec, opts?: SceneMoonshotLoadOptions): { url: string; integrity: string } {
  if (opts && typeof opts.resolveChunk === "function") {
    const res = opts.resolveChunk(spec);
    if (typeof res === "string") return { url: res.trim(), integrity: "" };
    if (res && typeof res === "object") return { url: String(res.url || "").trim(), integrity: String(res.integrity || "").trim() };
  }
  try {
    if (typeof document !== "undefined" && typeof document.querySelector === "function") {
      const tag = document.querySelector<HTMLScriptElement>('script[data-gosx-script="feature-scene3d"]') || document.querySelector<HTMLScriptElement>('script[data-gosx-script="bootstrap"]');
      if (tag) {
        const url = (tag.dataset && tag.dataset[spec.datasetKey]) || (typeof tag.getAttribute === "function" && tag.getAttribute(spec.urlAttr)) || "";
        const integrity = (tag.dataset && tag.dataset[spec.integrityKey]) || (typeof tag.getAttribute === "function" && tag.getAttribute(spec.integrityAttr)) || "";
        return { url: String(url).trim(), integrity: String(integrity).trim() };
      }
    }
  } catch (_e) {}
  return { url: "", integrity: "" };
}

function reportMoonshotChunkIssue(key: string, url: string, error: any): void {
  const name = "scene3d-" + key;
  if (sceneMoonshotReported[name]) return;
  sceneMoonshotReported[name] = true;
  const message = String(error && error.message || error);
  if (typeof console !== "undefined" && typeof console.error === "function") {
    console.error("[gosx] " + message + (url ? " (" + url + ")" : ""));
  }
  if (typeof window !== "undefined") {
    (window as any).__gosx?.reportIssue?.({ scope: "scene3d", type: "chunk", component: "GoSXScene3D", ref: name, source: url, message, error, fallback: "none" });
  }
}

function recordMoonshotTelemetry(entry: SceneMoonshotTelemetryEntry): void {
  const prev = sceneMoonshotTelemetryEntries[entry.key];
  if (prev) entry.dedupHits += prev.dedupHits;
  sceneMoonshotTelemetryEntries[entry.key] = entry;
}

// sceneEnsureMoonshotChunkLoaded demand-loads a single Moonshot chunk URL with
// deduplicated in-flight promise coalescing, SRI integrity, and telemetry.
function sceneEnsureMoonshotChunkLoaded(key: string, opts?: SceneMoonshotLoadOptions): Promise<any> {
  const spec = findMoonshotChunkSpec(key);
  if (!spec) {
    return Promise.reject(new Error("unknown Moonshot chunk: " + String(key)));
  }
  key = spec.key;
  const existing = publishedMoonshotChunkAPI(spec);
  if (existing) {
    sceneNotifyChunkReady(key, existing);
    recordMoonshotTelemetry({ key: spec.key, status: "already-loaded", url: "", integrity: "", durationMs: 0, dedupHits: 0 });
    return Promise.resolve({ key: spec.key, api: existing, status: "already-loaded" });
  }
  const inflight = sceneMoonshotInFlight[spec.key];
  if (inflight) {
    sceneMoonshotDedupHits++;
    if (sceneMoonshotTelemetryEntries[spec.key]) sceneMoonshotTelemetryEntries[spec.key]!.dedupHits++;
    return inflight;
  }

  const meta = resolveMoonshotChunkMeta(spec, opts);
  if (!meta.url) {
    const missingErr = new Error("scene3d-" + spec.key + " chunk URL was not advertised");
    recordMoonshotTelemetry({ key: spec.key, status: "missing-url", url: "", integrity: meta.integrity, durationMs: 0, dedupHits: 0, error: missingErr.message });
    reportMoonshotChunkIssue(spec.key, "", missingErr);
    return Promise.reject(missingErr);
  }

  const startMs = Date.now();
  function attempt(): Promise<any> {
    return new Promise((resolve, reject) => {
      if (typeof document === "undefined" || !document.head) {
        reject(new Error("document unavailable for loading scene3d-" + spec!.key));
        return;
      }
      const script = document.createElement("script");
      script.async = false;
      script.type = "text/javascript";
      script.setAttribute("type", "text/javascript");
      script.setAttribute("crossorigin", "anonymous");
      script.setAttribute("referrerpolicy", "no-referrer");
      script.setAttribute("data-gosx-script", "feature-scene3d-" + key);
      if (meta.integrity) script.setAttribute("integrity", meta.integrity);
      script.src = meta.url;
      script.setAttribute("src", meta.url);
      if (typeof gosxApplyCurrentScriptNonce === "function") gosxApplyCurrentScriptNonce(script);
      function finish(error?: Error) {
        clearTimeout(timeout);
        script.onload = script.onerror = null;
        if (error) {
          script.parentNode?.removeChild(script);
          reject(error);
        } else {
          recordMoonshotTelemetry({ key, status: "loaded", ...meta, durationMs: Date.now() - startMs, dedupHits: 0 });
          resolve({ key, api: publishedMoonshotChunkAPI(spec!), ...meta, status: "loaded" });
        }
      }
      const timeout = setTimeout(() => finish(new Error("timed out loading scene3d-" + key)), 15000);
      script.onerror = () => finish(new Error("failed to load scene3d-" + key + " chunk"));
      script.onload = () => finish(publishedMoonshotChunkAPI(spec!) ? undefined : new Error("scene3d-" + key + " did not publish " + spec!.apiKey));
      try { document.head.appendChild(script); } catch (error) { finish(error as Error); }
    });
  }

  async function load() {
    const retries = ["webgpu-water", "webgpu-crowd", "control-forms"].includes(key) ? 2 : 0;
    for (let n = 0; ; n++) {
      try { return await attempt(); }
      catch (error) {
        if (n >= retries) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * (n + 1)));
        const api = publishedMoonshotChunkAPI(spec!);
        if (api) return { key, api, status: "already-loaded" };
      }
    }
  }
  const promise = load().then(result => {
    delete sceneMoonshotInFlight[key];
    sceneNotifyChunkReady(key, result.api);
    return result;
  }).catch((err: any) => {
    delete sceneMoonshotInFlight[spec.key];
    const msg = String(err && err.message || err);
    recordMoonshotTelemetry({ key: spec.key, status: "failed", url: meta.url, integrity: meta.integrity, durationMs: Math.max(0, Date.now() - startMs), dedupHits: 0, error: msg });
    reportMoonshotChunkIssue(spec.key, meta.url, err);
    return Promise.reject(err);
  });

  sceneMoonshotInFlight[spec.key] = promise;
  return promise;
}

// sceneLoadMoonshotChunks inspects a SceneIR/SceneRenderBundle and demand-loads
// all required Moonshot chunks. Returns immediately with empty lists on default scenes.
function sceneLoadMoonshotChunks(bundle: any, opts?: SceneMoonshotLoadOptions): Promise<{ requested: string[]; loaded: string[]; failed: Array<{ key: string; error: string }> }> {
  const requested = sceneDetectMoonshotChunks(bundle);
  if (requested.length === 0) {
    return Promise.resolve({ requested: [], loaded: [], failed: [] });
  }
  const loaded: string[] = [];
  const failed: Array<{ key: string; error: string }> = [];
  const tasks = requested.map((key) =>
    sceneEnsureMoonshotChunkLoaded(key, opts).then(
      () => { loaded.push(key); },
      (err: any) => { failed.push({ key, error: String(err && err.message || err) }); }
    )
  );
  return Promise.all(tasks).then(() => {
    if (loaded.length > 0 && opts && opts.mount && typeof opts.mount.dispatchEvent === "function" && typeof CustomEvent === "function") {
      opts.mount.dispatchEvent(new CustomEvent("gosx:scene3d:moonshot-chunks-ready", { detail: { loaded, requested } }));
    }
    if (opts && opts.throwOnError && failed.length > 0) {
      throw new Error("failed Moonshot chunks: " + failed.map((f) => f.key + " (" + f.error + ")").join(", "));
    }
    return { requested, loaded, failed };
  });
}

function sceneGetMoonshotChunkTelemetry(): { dedupHits: number; entries: Record<string, SceneMoonshotTelemetryEntry> } {
  const entries: Record<string, SceneMoonshotTelemetryEntry> = {};
  const keys = Object.keys(sceneMoonshotTelemetryEntries);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    entries[k] = Object.assign({}, sceneMoonshotTelemetryEntries[k]);
  }
  return { dedupHits: sceneMoonshotDedupHits, entries };
}

// sceneShaderWarmupFrame returns this frame's warm-up bundle, or null. The
// chunk lowers materials with the base's material profile, passed in here.
function sceneShaderWarmupFrame(mount: any, props: any, renderer: any): any {
  const api: any = props && props.shaderWarmup && (window as any).__gosx_scene3d_warmup_api;
  return api ? api.frame(mount, props, renderer, sceneObjectMaterialProfile) : null;
}

// sceneShaderWarmupSettle records a frame's outcome after render.
function sceneShaderWarmupSettle(meta: any, outcome: any): any {
  const api: any = meta && meta.warmup && (window as any).__gosx_scene3d_warmup_api;
  return api ? api.settle(meta, outcome) : outcome;
}

// sceneRegisterTextAtlases draws the scene's atlases. Atlases that arrive in a
// later prop update load the chunk then and redraw the mount when it lands.
function sceneRegisterTextAtlases(props: any, mount: any): void {
  const list = props && props.textAtlases;
  if (!Array.isArray(list) || !list.length) return;
  const api: any = (window as any).__gosx_scene3d_text_atlas_api;
  if (api) return api.register(list);
  ensureSceneGatedFeatureLoaded("text-atlas", "gosxScene3dTextAtlasUrl", "").then(function() {
    if (mount && typeof mount.dispatchEvent === "function") mount.dispatchEvent(new CustomEvent("gosx:scene3d:program-ready"));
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

// The lazy renderer chunks read the resolver and moonshot chunk loader through the scene API.
const sceneApiRef = (window as any).__gosx_scene3d_api || ((window as any).__gosx_scene3d_api = {});
sceneApiRef.sceneTextAtlasURL = sceneTextAtlasURL;
sceneApiRef.detectMoonshotChunks = sceneDetectMoonshotChunks;
sceneApiRef.loadMoonshotChunks = sceneLoadMoonshotChunks;
sceneApiRef.ensureMoonshotChunkLoaded = sceneEnsureMoonshotChunkLoaded;
sceneApiRef.getMoonshotChunkTelemetry = sceneGetMoonshotChunkTelemetry;
sceneApiRef.moonshotChunkSpecs = SCENE_MOONSHOT_CHUNK_SPECS;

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
        sceneEnsureMoonshotChunkLoaded("overlay-dom").then(() => {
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
      sceneEnsureMoonshotChunkLoaded("dom-regions").then(() => { loading = false; activate(); }, () => { loading = false; });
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
