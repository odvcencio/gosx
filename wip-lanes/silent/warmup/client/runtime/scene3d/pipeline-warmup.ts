// pipeline-warmup.ts — compile declared shaders before the first frame draws.
//
// Props.shaderWarmup lists materials and draw variants that a scene uses later:
// objects that spawn, a material swap, a skinned or instanced copy. Until the
// renderer reports every program ready, each frame's metadata carries one
// synthetic bundle of those variants. The backends prepare it beside the real
// bundle, so WebGL2 links through KHR_parallel_shader_compile and WebGPU
// through createRenderPipelineAsync, and the frame waits while any program is
// pending. A first use after boot then finds its program in the cache.
//
// Props.pipelineWarmup lists raw renderer pipelines. They travel with the last
// batch, and each backend compiles the entries written in its shader language.
//
// Progress is published on the mount for loading screens and game/boot:
// data-gosx-scene3d-shaders (compiling | ready), -shaders-done, -shaders-total,
// and the "gosx:scene3d:shader-progress" event with {done, total, failed, ready}.
//
// This module ships in the opt-in bootstrap-feature-scene3d-warmup.js chunk,
// which a page advertises only for scenes that set Props.shaderWarmup (the
// monolith carries it inline). The mount loads it before the first frame and
// reaches it through the shims in optional-chunks.ts.
(function() {
const sceneShaderWarmups = new WeakMap<any, any>();
const SCENE_WARMUP_IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// sceneShaderWarmupPlan prioritizes visible materials while preserving authored
// order for other declared variants, making large manifests progressive.
function sceneShaderWarmupPlan(spec: any): any {
  const materials = Array.isArray(spec && spec.materials)
    ? spec.materials.filter(function(entry: any) { return entry && typeof entry === "object"; })
    : [];
  return materials.map(function(entry: any, index: number) {
    const item = entry && typeof entry === "object" ? entry : {};
    return { entry: item, index, visible: item.visible === true || item.visibility === "visible", declared: item.declared !== false };
  }).sort(function(a: any, b: any) {
    return Number(b.visible) - Number(a.visible) || Number(b.declared) - Number(a.declared) || a.index - b.index;
  }).map(function(item: any) { return item.entry; });
}

function sceneShaderWarmupBudget(spec: any): number {
  const value = Number(spec && (spec.perFrameBudget || spec.materialsPerFrame));
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(32, Math.floor(value))) : 2;
}

// sceneShaderWarmupBundle lowers one authored batch into the bundle shape both
// prepare passes read. Records use minimal geometry; nothing draws them.
function sceneShaderWarmupBundle(spec: any, sceneObjectMaterialProfile: any): any {
  const sceneApi: any = (window as any).__gosx_scene3d_api || {};
  const sceneWorldObjectRenderPass = sceneApi.sceneWorldObjectRenderPass;
  const scenePBRObjectRenderPass = sceneApi.scenePBRObjectRenderPass;
  const entries = Array.isArray(spec && spec.materials) ? spec.materials : [];
  const postEntries = Array.isArray(spec && spec.postEffects) ? spec.postEffects : [];
  const particleEntries = Array.isArray(spec && spec.particles) ? spec.particles : [];
  const bundle: any = { materials: [], meshObjects: [], instancedMeshes: [], lights: [], postEffects: [], warmupParticles: [] };
  const passes: any = { opaque: [], alpha: [], additive: [] };
  postEntries.forEach(function(effect: any) {
    const kind = typeof effect === "string" ? effect : (effect && typeof effect.kind === "string" ? effect.kind : "");
    if (kind) bundle.postEffects.push(typeof effect === "object" && effect ? effect : { kind });
  });
  particleEntries.forEach(function(p: any) {
    if (p && typeof p === "object") bundle.warmupParticles.push(p);
  });
  entries.forEach(function(entry: any, i: number) {
    if (!entry || typeof entry !== "object") return;
    const source = Object.assign({ kind: "mesh" }, entry.material || {}, { id: "__gosx-warmup-" + i });
    const material = sceneObjectMaterialProfile(source);
    const materialIndex = bundle.materials.push(material) - 1;
    const renderPass = sceneWorldObjectRenderPass(source, material);
    const castShadow = entry.castShadow === true;
    if (castShadow) bundle.lights = [{ kind: "directional", castShadow: true }];
    if (entry.instances > 0) {
      bundle.instancedMeshes.push({ id: source.id, kind: "box", materialIndex, renderPass, castShadow, count: Math.floor(entry.instances), doubleSided: entry.doubleSided === true });
      return;
    }
    const skinned = entry.skinned === true;
    const vertices: any = { count: 3, positions: new Float32Array(9) };
    if (skinned) { vertices.joints = new Float32Array(12); vertices.weights = new Float32Array(12); }
    const record: any = {
      id: source.id, kind: "mesh", materialIndex, renderPass, castShadow, doubleSided: entry.doubleSided === true,
      vertices, directVertices: true, vertexOffset: 0, vertexCount: 3, modelMatrix: SCENE_WARMUP_IDENTITY,
      skin: skinned ? { jointMatrices: new Float32Array(SCENE_WARMUP_IDENTITY) } : null,
    };
    bundle.meshObjects.push(record);
    passes[scenePBRObjectRenderPass(record, material)].push(record);
  });
  // A backend takes the entries out of the list, so each compiles once.
  bundle.pipelines = Array.isArray(spec && spec.pipelines) ? spec.pipelines.slice() : [];
  // WebGPU prepares from precomputed passes; the hash keys its variant cache.
  bundle.prepared = { pbrPasses: passes, pipelineVariantHash: "warmup:" + entries.length + ":" + bundle.postEffects.length + ":" + bundle.warmupParticles.length };
  return bundle;
}

function sceneShaderWarmupPublish(mount: any, state: any, counts: any) {
  const done = Math.max(0, counts.total - counts.pending);
  const key = state.phase + ":" + done + ":" + counts.total + ":" + counts.failed;
  if (key === state.published) return;
  state.published = key;
  if (typeof mount.setAttribute === "function") {
    mount.setAttribute("data-gosx-scene3d-shaders", state.phase);
    mount.setAttribute("data-gosx-scene3d-shaders-done", String(done));
    mount.setAttribute("data-gosx-scene3d-shaders-total", String(counts.total));
  }
  if (typeof mount.dispatchEvent === "function" && typeof CustomEvent === "function") {
    mount.dispatchEvent(new CustomEvent("gosx:scene3d:shader-progress", { bubbles: true, detail: {
      done, total: counts.total, failed: counts.failed, ready: state.phase === "ready", backend: state.backend,
    } }));
  }
}

function sceneShaderWarmupCounts(renderer: any): any {
  const counts = typeof renderer.shaderPrograms === "function" && renderer.shaderPrograms() || {};
  return { total: counts.total | 0, pending: counts.pending | 0, failed: counts.failed | 0 };
}

// sceneShaderWarmupStep returns the warm-up bundle for this frame, or null.
// A replacement renderer (WebGPU device loss, WebGL fallback) restarts the
// warm-up.
// Builds the pass of a listed post effect before a frame draws it, and hands it
// to the first slot that asks the pass chunk for one. formats are the WebGPU
// output formats; WebGL2 has none.
function sceneWarmupPass(kinds: any, state: any, effect: any, formats?: string[]): void {
  const kind = effect.kind, host = state.device || state.gl, held = kinds?.[kind];
  if (!held || held.host === host || Object.values(state).some((e: any) => e && e.kind === kind)) return;
  const make = held.make || held;
  try {
    const pass = make(host);
    pass.prepare?.(effect, formats);
    kinds[kind] = Object.assign((other: any) => other === host ? (kinds[kind] = make, pass) : make(other), { host, make });
  } catch (error: any) {
    console.warn("[gosx] " + kind + " warm-up:", error && error.message || error);
  }
}

function sceneShaderWarmupStep(mount: any, props: any, renderer: any, profile: any): any {
  const pipelines = props && (props.pipelineWarmup || props.scene?.pipelineWarmup);
  let spec = props && (props.shaderWarmup || (props.scene && props.scene.shaderWarmup));
  if (!(spec || pipelines) || !mount || !renderer) return null;
  let state = sceneShaderWarmups.get(mount);
  if (!state || state.renderer !== renderer) {
    if (state && state.readyHandler && typeof state.mount.removeEventListener === "function") {
      state.mount.removeEventListener("gosx:scene3d:program-ready", state.readyHandler);
    }
    state = {
      renderer, phase: "compiling", published: "", backend: String(renderer.kind || ""),
      source: (spec = Object.assign({}, spec, { pipelines })), plan: sceneShaderWarmupPlan(spec), cursor: 0, budget: sceneShaderWarmupBudget(spec),
      currentBundle: null, currentBatchSize: 0, mount, started: Date.now(),
    };
    sceneShaderWarmups.set(mount, state);
    if (typeof mount.addEventListener === "function") {
      state.readyHandler = function() {
        // A chunk that finished loading raises this event too: a batch no
        // renderer has taken is not done.
        if (sceneShaderWarmups.get(mount) !== state || state.phase === "ready" || !state.currentBundle?.taken) return;
        state.cursor += state.currentBatchSize;
        state.currentBatchSize = 0;
        state.currentBundle = null;
        if (state.cursor >= state.plan.length) state.phase = "ready";
        const counts = sceneShaderWarmupCounts(renderer);
        counts.pending = 0;
        sceneShaderWarmupPublish(mount, state, counts);
      };
      mount.addEventListener("gosx:scene3d:program-ready", state.readyHandler);
    }
  }
  if (state.phase === "ready") return null;
  if (!state.currentBundle) {
    const end = Math.min(state.plan.length, state.cursor + state.budget);
    const isFinal = end >= state.plan.length;
    const batchSpec = Object.assign({}, state.source, {
      materials: state.plan.slice(state.cursor, end),
      postEffects: isFinal ? state.source.postEffects : [],
      particles: isFinal ? state.source.particles : [],
      pipelines: isFinal ? state.source.pipelines : [],
    });
    state.currentBatchSize = end - state.cursor;
    state.currentBundle = sceneShaderWarmupBundle(batchSpec, profile);
    // Two batches of one size must not share a variant key.
    state.currentBundle.prepared.pipelineVariantHash += ":" + state.cursor;
    state.currentBundle.warmupState = state;
    // WebGPU lays every draw out for the richest listed material.
    state.currentBundle.listedMaterials = state.plan.map((entry: any) => profile(entry.material || {}));
  }
  sceneShaderWarmupPublish(mount, state, sceneShaderWarmupCounts(renderer));
  sceneShaderWarmupPoll(state);
  return state.currentBundle;
}

// sceneShaderWarmupFinish runs after render. A batch is done when a frame that
// carried it was submitted and no program is still compiling: WebGPU submits
// while warm-up pipelines compile. Until then, a poll publishes progress each
// animation frame; the backend's ready event asks for the next frame.
function sceneShaderWarmupFinish(meta: any, outcome: any): any {
  const state = meta && meta.warmup && meta.warmup.warmupState;
  if (!state || state.phase === "ready") return outcome;
  const counts = sceneShaderWarmupCounts(state.renderer);
  if (outcome === "submitted" && !counts.pending) {
    state.cursor += state.currentBatchSize;
    state.currentBatchSize = 0;
    state.currentBundle = null;
    if (state.cursor >= state.plan.length) state.phase = "ready";
    else sceneShaderWarmupNextBatch(state);
  } else if (!state.poll) {
    sceneShaderWarmupPoll(state);
  }
  sceneShaderWarmupPublish(state.mount, state, counts);
  return outcome;
}

// A still scene draws no further frame by itself, so ask the mount for one.
function sceneShaderWarmupNextBatch(state: any) {
  if (typeof requestAnimationFrame !== "function" || typeof CustomEvent !== "function") return;
  requestAnimationFrame(function() {
    if (sceneShaderWarmups.get(state.mount) === state) state.mount.dispatchEvent?.(new CustomEvent("gosx:scene3d:program-ready"));
  });
}

function sceneShaderWarmupPoll(state: any) {
  const next = typeof requestAnimationFrame === "function"
    ? requestAnimationFrame
    : typeof setTimeout === "function" ? function(callback: any) { return setTimeout(callback, 50); } : null;
  if (!next) return;
  state.poll = true;
  next(function() {
    state.poll = false;
    // A disposed or stuck mount stops polling after two minutes; the boot
    // gate's own stall timer reports a warm-up that never finishes.
    if (state.phase === "ready" || sceneShaderWarmups.get(state.mount) !== state || state.mount.isConnected === false || Date.now() - state.started > 120000) return;
    const counts = sceneShaderWarmupCounts(state.renderer);
    if (state.backend === "webgl" && !state.renderer.settlesByResult && state.currentBundle && counts.total > 0 && counts.pending === 0) {
      state.cursor += state.currentBatchSize;
      state.currentBatchSize = 0;
      state.currentBundle = null;
      if (state.cursor >= state.plan.length) state.phase = "ready";
    }
    sceneShaderWarmupPublish(state.mount, state, counts);
    if (state.phase !== "ready") sceneShaderWarmupPoll(state);
  });
}

// sceneWarmupPipelines compiles the WebGPU entries of Props.pipelineWarmup. An
// entry names its WGSL (wgsl, or one source per stage in wgslSources) and the
// pipeline descriptor without modules; the layout defaults to "auto". A failed
// entry is reported and leaves the scene's own pipelines alone.
function sceneWarmupPipelines(device: any, list: any[]) {
  const guard = device.__gosxPipelineGuard;
  const warn = function(entry: any, reason: any) {
    console.warn("[gosx] PipelineWarmup entry " + JSON.stringify(entry.label || "") + ": " + (reason && reason.message || reason));
  };
  for (const entry of list ? list.splice(0) : []) {
    if (!entry || entry.vertexGLSL || entry.fragmentGLSL) continue; // WebGL2 entry
    const sources = entry.wgslSources || {}, desc = entry.descriptor || {};
    const compute = entry.kind === "compute-pipeline" || Boolean(desc.compute);
    const stage = function(name: string) {
      const code = sources[name] || entry.wgsl;
      if (!code) throw new Error("no WGSL for the " + name + " stage");
      return Object.assign({}, desc[name], { module: device.createShaderModule({ label: entry.label, code }) });
    };
    try {
      if (entry.kind === "shader-module") { device.createShaderModule({ label: entry.label, code: entry.wgsl }); continue; }
      const descriptor: any = Object.assign({}, desc, { label: entry.label, layout: desc.layout || "auto" });
      if (compute) descriptor.compute = stage("compute");
      else {
        descriptor.vertex = stage("vertex");
        if (desc.fragment) descriptor.fragment = stage("fragment");
      }
      if (guard) { guard.pending++; guard.created++; }
      const done = function() { if (guard && --guard.pending === guard.deferredCount) guard.changed(); };
      device[compute ? "createComputePipelineAsync" : "createRenderPipelineAsync"](descriptor).then(function(pipeline: any) {
        // Held for the renderer's lifetime: the browser shares a live pipeline with an equal later request.
        if (guard) (guard.warmed || (guard.warmed = [])).push(pipeline);
        done();
      }, function(error: any) { warn(entry, error); done(); });
    } catch (error) {
      warn(entry, error);
    }
  }
}

(window as any).__gosx_scene3d_warmup_api = { frame: sceneShaderWarmupStep, settle: sceneShaderWarmupFinish, pipelines: sceneWarmupPipelines, effect: sceneWarmupPass };
})();
