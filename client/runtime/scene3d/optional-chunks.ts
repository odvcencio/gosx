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

const SCENE_MOONSHOT_CHUNK_SPECS: readonly SceneMoonshotChunkSpec[] = [
  { key: "visbuffer", datasetKey: "gosxScene3dVisbufferUrl", integrityKey: "gosxScene3dVisbufferIntegrity", urlAttr: "data-gosx-scene3d-visbuffer-url", integrityAttr: "data-gosx-scene3d-visbuffer-integrity", apiKey: "__gosx_scene3d_visbuffer_wgpu_api" },
  { key: "vsm", datasetKey: "gosxScene3dVsmUrl", integrityKey: "gosxScene3dVsmIntegrity", urlAttr: "data-gosx-scene3d-vsm-url", integrityAttr: "data-gosx-scene3d-vsm-integrity", apiKey: "__gosx_scene3d_vsm_wgpu_api" },
  { key: "taau", datasetKey: "gosxScene3dTaauUrl", integrityKey: "gosxScene3dTaauIntegrity", urlAttr: "data-gosx-scene3d-taau-url", integrityAttr: "data-gosx-scene3d-taau-integrity", apiKey: "__gosx_scene3d_taau_wgpu_api" },
  { key: "hair-sss", datasetKey: "gosxScene3dHairSssUrl", integrityKey: "gosxScene3dHairSssIntegrity", urlAttr: "data-gosx-scene3d-hair-sss-url", integrityAttr: "data-gosx-scene3d-hair-sss-integrity", apiKey: "__gosx_scene3d_hair_sss_wgpu_api" },
  { key: "gpu-bvh", datasetKey: "gosxScene3dGpuBvhUrl", integrityKey: "gosxScene3dGpuBvhIntegrity", urlAttr: "data-gosx-scene3d-gpu-bvh-url", integrityAttr: "data-gosx-scene3d-gpu-bvh-integrity", apiKey: "__gosx_scene3d_bvh_wgpu_api" },
  { key: "gi", datasetKey: "gosxScene3dGiUrl", integrityKey: "gosxScene3dGiIntegrity", urlAttr: "data-gosx-scene3d-gi-url", integrityAttr: "data-gosx-scene3d-gi-integrity", apiKey: "__gosx_scene3d_gi_wgpu_api" },
  { key: "pathtracer", datasetKey: "gosxScene3dPathtracerUrl", integrityKey: "gosxScene3dPathtracerIntegrity", urlAttr: "data-gosx-scene3d-pathtracer-url", integrityAttr: "data-gosx-scene3d-pathtracer-integrity", apiKey: "__gosx_scene3d_pathtracer_wgpu_api" },
  { key: "elio-vfx", datasetKey: "gosxScene3dElioVfxUrl", integrityKey: "gosxScene3dElioVfxIntegrity", urlAttr: "data-gosx-scene3d-elio-vfx-url", integrityAttr: "data-gosx-scene3d-elio-vfx-integrity", apiKey: "__gosx_scene3d_elio_vfx_api" },
  { key: "elio-synth", datasetKey: "gosxScene3dElioSynthUrl", integrityKey: "gosxScene3dElioSynthIntegrity", urlAttr: "data-gosx-scene3d-elio-synth-url", integrityAttr: "data-gosx-scene3d-elio-synth-integrity", apiKey: "__gosx_scene3d_elio_synth_api" },
  { key: "world-stream", datasetKey: "gosxScene3dWorldStreamUrl", integrityKey: "gosxScene3dWorldStreamIntegrity", urlAttr: "data-gosx-scene3d-world-stream-url", integrityAttr: "data-gosx-scene3d-world-stream-integrity", apiKey: "__gosx_scene3d_world_stream_api", altApiKey: "__gosx_scene3d_floating_origin_api" },
  { key: "pipeline-idb-cache", datasetKey: "gosxScene3dPipelineIdbCacheUrl", integrityKey: "gosxScene3dPipelineIdbCacheIntegrity", urlAttr: "data-gosx-scene3d-pipeline-idb-cache-url", integrityAttr: "data-gosx-scene3d-pipeline-idb-cache-integrity", apiKey: "__gosx_scene3d_pipeline_idb_cache_api" },
  { key: "postfx-webgpu", datasetKey: "gosxScene3dPostfxWebgpuUrl", integrityKey: "gosxScene3dPostfxWebgpuIntegrity", urlAttr: "data-gosx-scene3d-postfx-webgpu-url", integrityAttr: "data-gosx-scene3d-postfx-webgpu-integrity", apiKey: "__gosx_scene3d_postfx_webgpu_api" },
];

const sceneMoonshotInFlight: Record<string, Promise<any>> = Object.create(null);
const sceneMoonshotReported: Record<string, boolean> = Object.create(null);
const sceneMoonshotTelemetryEntries: Record<string, SceneMoonshotTelemetryEntry> = Object.create(null);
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
  const existing = publishedMoonshotChunkAPI(spec);
  if (existing) {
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
  const promise = new Promise<any>((resolve, reject) => {
    if (typeof document === "undefined" || !document.createElement || !document.head) {
      reject(new Error("document unavailable for loading scene3d-" + spec.key));
      return;
    }
    const script = document.createElement("script");
    script.async = false;
    script.type = "text/javascript";
    script.setAttribute("type", "text/javascript");
    script.setAttribute("crossorigin", "anonymous");
    script.setAttribute("referrerpolicy", "no-referrer");
    script.setAttribute("data-gosx-script", "feature-scene3d-" + spec.key);
    if (meta.integrity) script.setAttribute("integrity", meta.integrity);
    script.src = meta.url;
    script.setAttribute("src", meta.url);
    if (typeof gosxApplyCurrentScriptNonce === "function") gosxApplyCurrentScriptNonce(script);
    script.onload = () => {
      const api = publishedMoonshotChunkAPI(spec);
      if (api) {
        const durationMs = Math.max(0, Date.now() - startMs);
        recordMoonshotTelemetry({ key: spec.key, status: "loaded", url: meta.url, integrity: meta.integrity, durationMs, dedupHits: 0 });
        resolve({ key: spec.key, api, url: meta.url, integrity: meta.integrity, status: "loaded" });
      } else {
        reject(new Error("scene3d-" + spec.key + " chunk loaded but did not publish " + spec.apiKey));
      }
    };
    script.onerror = (err: any) => {
      reject(err && err.message ? err : new Error("failed to load scene3d-" + spec.key + " chunk"));
    };
    document.head.appendChild(script);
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
