// mount-backend.ts — Scene3D backend selection.
// @ts-check
//
// Reads the scene bundle plus the browser capability profile and decides which
// GPU backend to try first. 20b resolves the renderer factory that decision
// names.
//
// Depends on 15c-scene-backend-registry.ts and the runtime capability helpers
// 26d-feature-scene3d-prefix.js bridges. Nothing here touches a GPU object.

/**
 * @typedef {object} GoSXSceneBackendSelection
 * @property {string} backend
 * @property {string[]} degradedFeatures
 */
  function gosxSceneEmit(level: any, msg: any, fields: any) {
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_emit === "function") {
        window.__gosx_emit(level, "scene3d", msg, fields || {});
      }
    } catch (_err) {
      /* telemetry must never surface to users */
    }
  }

  const SCENE3D_DEBUG_SCHEMA = "gosx.scene3d.debug.v1";

  function sceneDebugRegistry() {
    if (typeof window === "undefined") {
      return null;
    }
    let registry = window.__gosx_scene3d_debug_registry;
    if (!registry) {
      registry = new Map();
      try {
        Object.defineProperty(window, "__gosx_scene3d_debug_registry", {
          configurable: true,
          value: registry,
        });
      } catch (_err) {
        window.__gosx_scene3d_debug_registry = registry;
      }
    }
    if (!window.__gosx_scene3d_debug || window.__gosx_scene3d_debug.schema !== SCENE3D_DEBUG_SCHEMA) {
      const api = {
        schema: SCENE3D_DEBUG_SCHEMA,
        listSurfaces() {
          return sceneDebugSurfaceRecords(registry).map(function(record) {
            return sceneDebugReadSnapshot(record, "summary");
          }).filter(Boolean);
        },
        inspect(surfaceID: any) {
          const record = sceneDebugFindSurface(registry, surfaceID);
          return record ? sceneDebugReadSnapshot(record, "full") : null;
        },
        captureFrame(surfaceID: any) {
          const record = sceneDebugFindSurface(registry, surfaceID);
          if (!record || typeof record.captureFrame !== "function") {
            return { surfaceID: String(surfaceID || ""), dataURL: null, reason: "surface-not-found" };
          }
          try {
            return sceneDebugClone(record.captureFrame(), 4);
          } catch (err) {
            return {
              surfaceID: String(surfaceID || ""),
              dataURL: null,
              reason: "capture-failed",
              error: err && err.message ? String(err.message) : String(err || ""),
            };
          }
        },
        getDiagnostics(surfaceID: any) {
          const snapshot = this.inspect(surfaceID);
          return snapshot && Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
        },
        getFeatureMatrix(surfaceID: any) {
          const snapshot = this.inspect(surfaceID);
          return snapshot && snapshot.features ? snapshot.features : {};
        },
        getGPUResources(surfaceID: any) {
          const snapshot = this.inspect(surfaceID);
          return snapshot && snapshot.gpuResources ? snapshot.gpuResources : {};
        },
        getLastPick(surfaceID: any) {
          const snapshot = this.inspect(surfaceID);
          return snapshot && snapshot.lastPick ? snapshot.lastPick : null;
        },
      };
      try {
        Object.defineProperty(window, "__gosx_scene3d_debug", {
          configurable: true,
          value: api,
        });
      } catch (_err) {
        window.__gosx_scene3d_debug = api;
      }
    }
    return registry;
  }

  function sceneDebugSurfaceRecords(registry: any) {
    const records: any[] = [];
    if (!registry || typeof registry.forEach !== "function") {
      return records;
    }
    registry.forEach(function(record: any) {
      if (record) {
        records.push(record);
      }
    });
    return records;
  }

  function sceneDebugFindSurface(registry: any, surfaceID: any) {
    const records = sceneDebugSurfaceRecords(registry);
    if (records.length === 0) {
      return null;
    }
    if (surfaceID == null || String(surfaceID).trim() === "") {
      return records.length === 1 ? records[0] : null;
    }
    const wanted = String(surfaceID);
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (record.key === wanted || record.id === wanted || record.mountID === wanted || record.engineID === wanted) {
        return record;
      }
    }
    return null;
  }

  function sceneDebugReadSnapshot(record: any, mode: any) {
    if (!record || typeof record.snapshot !== "function") {
      return null;
    }
    try {
      return sceneDebugClone(record.snapshot(mode || "full"), 6);
    } catch (err) {
      return {
        schema: SCENE3D_DEBUG_SCHEMA,
        id: record.id || "",
        mountID: record.mountID || "",
        engineID: record.engineID || "",
        diagnostics: [{
          severity: "error",
          code: "scene.debug.snapshot_failed",
          message: err && err.message ? String(err.message) : String(err || ""),
        }],
      };
    }
  }

  function sceneDebugRegisterSurface(record: any) {
    const registry = sceneDebugRegistry();
    if (!registry || !record) {
      return function() {};
    }
    const key = String(record.key || record.engineID || record.mountID || ("scene-" + registry.size));
    record.key = key;
    registry.set(key, record);
    return function() {
      if (registry.get(key) === record) registry.delete(key);
    };
  }

  function sceneDebugClone(value: any, depth: any, seen?: any): any {
    if (value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    if (typeof value === "function") {
      return undefined;
    }
    if (depth <= 0) {
      return Array.isArray(value) ? [] : {};
    }
    seen = seen || [];
    if (seen.indexOf(value) >= 0) {
      return undefined;
    }
    seen.push(value);
    if (Array.isArray(value)) {
      const out: any[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const next = sceneDebugClone(value[i], depth - 1, seen);
        if (next !== undefined) {
          out.push(next);
        }
      }
      seen.pop();
      return out;
    }
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(value)) {
      const slice = Array.prototype.slice.call(value, 0, Math.min((value as any).length || 0, 64));
      seen.pop();
      return {
        type: value.constructor && value.constructor.name ? value.constructor.name : "TypedArray",
        length: (value as any).length || 0,
        preview: slice,
      };
    }
    if (value && value.nodeType === 1) {
      const node = {
        tagName: value.tagName || "",
        id: value.id || "",
      };
      seen.pop();
      return node;
    }
    const out: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      const next = sceneDebugClone(value[key], depth - 1, seen);
      if (next !== undefined) {
        out[key] = next;
      }
    }
    seen.pop();
    return out;
  }

  function sceneDebugMountID(mount: any, engineID: any) {
    const mountID = mount && mount.id ? String(mount.id) : "";
    return mountID || String(engineID || "");
  }

  function sceneDebugAttr(mount: any, name: any) {
    if (!mount || typeof mount.getAttribute !== "function") {
      return "";
    }
    const value = mount.getAttribute(name);
    return value == null ? "" : String(value);
  }

  function sceneDebugAttrNumber(mount: any, name: any) {
    const value = Number(sceneDebugAttr(mount, name));
    return Number.isFinite(value) ? value : 0;
  }

  function sceneDebugAddFeature(features: any, name: any, count: any) {
    const key = String(name || "").trim();
    const n = Math.max(0, Math.floor(sceneNumber(count == null ? 1 : count, 0)));
    if (!key || n <= 0) {
      return;
    }
    features[key] = (features[key] || 0) + n;
  }

  function sceneDebugKindFeature(prefix: any, kind: any, fallback: any) {
    const value = String(kind || fallback || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
    return value ? prefix + "." + value : "";
  }

  function sceneDebugCollectionArray(value: any) {
    if (Array.isArray(value)) {
      return value;
    }
    if (value && typeof value.forEach === "function" && typeof value.size === "number") {
      const out: any[] = [];
      value.forEach(function(entry: any) {
        out.push(entry);
      });
      return out;
    }
    return [];
  }

  // Ordered water field descriptors shared by manifest extraction and bundle hydration.
  // [name, isStringMap]: string fields are validated with trim() but copied verbatim;
  // map fields are copied by sceneWaterMountStringMap (own string entries only).
  const SCENE_MOUNT_WATER_FIELDS = [
    ["computeSource", 0], ["materialSource", 0],
    ["computeSourceFiles", 1], ["materialSourceFiles", 1],
    ["seedWGSL", 0], ["dropWGSL", 0], ["displacementWGSL", 0], ["simulationWGSL", 0],
    ["normalWGSL", 0], ["causticsWGSL", 0], ["poolVertexWGSL", 0], ["poolFragmentWGSL", 0],
    ["surfaceVertexWGSL", 0], ["surfaceFragmentWGSL", 0], ["surfaceBelowFragmentWGSL", 0],
    ["objectShadowWGSL", 0], ["objectMeshShadowVertexWGSL", 0], ["objectMeshShadowFragmentWGSL", 0],
  ];

  function sceneWaterMountStringMap(value: any) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const out: Record<string, any> = {};
    let count = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (typeof value[key] !== "string") continue;
      out[key] = value[key];
      count += 1;
    }
    return count ? out : null;
  }

  function sceneMountedWaterShaderSources() {
    const out: Record<string, any> = {};
    const script = typeof document !== "undefined" && document.getElementById ? document.getElementById("gosx-manifest") : null;
    // Prefer the parse the bootstrap runtime already published: it saves a
    // full re-parse of the manifest text, and on a page that opted into
    // data-gosx-release the DOM text is gone and the memo is the only copy.
    const memo = typeof window !== "undefined" ? window.__gosx_manifest : null;
    const memoized = script && memo && memo.element === script ? memo.value : null;
    if (!memoized && (!script || !script.textContent)) return out;
    try {
      const manifest = memoized || JSON.parse(script.textContent);
      const engines = Array.isArray(manifest && manifest.engines) ? manifest.engines : [];
      for (let ei = 0; ei < engines.length; ei += 1) {
        const scene = engines[ei] && engines[ei].props && engines[ei].props.scene;
        const systems = scene && Array.isArray(scene.waterSystems) ? scene.waterSystems : [];
        for (let wi = 0; wi < systems.length; wi += 1) {
          const water = systems[wi];
          if (!water || typeof water !== "object") continue;
          const id = typeof water.id === "string" && water.id ? water.id : ("scene-water-" + wi);
          const record = out[id] || { id };
          let changed = false;
          for (let fi = 0; fi < SCENE_MOUNT_WATER_FIELDS.length; fi += 1) {
            const name = SCENE_MOUNT_WATER_FIELDS[fi][0];
            if (SCENE_MOUNT_WATER_FIELDS[fi][1]) {
              const files = sceneWaterMountStringMap(water[name]);
              if (files) { record[name] = files; changed = true; }
            } else if (typeof water[name] === "string" && water[name].trim()) {
              record[name] = water[name];
              changed = true;
            }
          }
          if (changed) out[id] = record;
        }
      }
    } catch (_err) {}
    return out;
  }

  function sceneHydrateBundleWaterShaderSources(bundle: any, sources: any) {
    if (!bundle || !Array.isArray(bundle.waterSystems) || !sources || typeof sources !== "object") return bundle;
    const sourceKeys = Object.keys(sources);
    const singleSource = sourceKeys.length === 1 ? sources[sourceKeys[0]] : null;
    bundle.waterSystems = bundle.waterSystems.map(function(entry: any, index: any) {
      if (!entry || typeof entry !== "object") return entry;
      const id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-water-" + index);
      const source = sources[id] || singleSource;
      if (!source || typeof source !== "object") return entry;
      let hydrated = null;
      for (let fi = 0; fi < SCENE_MOUNT_WATER_FIELDS.length; fi += 1) {
        const name = SCENE_MOUNT_WATER_FIELDS[fi][0];
        const isMap = SCENE_MOUNT_WATER_FIELDS[fi][1];
        // Never overwrite a field the bundle already carries. For maps check
        // for a string entry in place instead of cloning via the string-map helper.
        let hasValue = false;
        if (isMap) {
          const existing = entry[name];
          if (existing && typeof existing === "object" && !Array.isArray(existing)) {
            for (const key in existing) {
              if (Object.prototype.hasOwnProperty.call(existing, key) && typeof existing[key] === "string") { hasValue = true; break; }
            }
          }
        } else {
          hasValue = typeof entry[name] === "string" && entry[name].trim().length > 0;
        }
        if (hasValue) continue;
        const value = isMap ? sceneWaterMountStringMap(source[name]) : (typeof source[name] === "string" && source[name].trim() ? source[name] : null);
        if (!value) continue;
        if (!hydrated) hydrated = Object.assign({}, entry);
        hydrated[name] = value;
      }
      return hydrated || entry;
    });
    return bundle;
  }

  function scenePublishWaterShaderSourcesToMount(mount: any, canvas: any, sources: any) {
    if (canvas) {
      canvas.__gosxScene3DWaterShaderSources = sources;
    }
    if (mount) {
      mount.__gosxScene3DWaterShaderSources = sources;
    }
    const canvasMount = canvas && canvas.parentNode;
    if (canvasMount && canvasMount !== mount) {
      canvasMount.__gosxScene3DWaterShaderSources = sources;
    }
  }

  const SCENE_WATER_ATTR_PREFIX = "data-gosx-scene3d-water-";
  type SceneWaterMount = Element & { __gosxScene3DWaterFrameSeq?: number; __gosxScene3DWaterSimulationSeq?: number };
  type SceneWaterSeqProp = "__gosxScene3DWaterFrameSeq" | "__gosxScene3DWaterSimulationSeq";
  function sceneWaterSetAttr(mount: SceneWaterMount, suffix: string, value: string) { setAttrValue(mount, SCENE_WATER_ATTR_PREFIX + suffix, value); }
  // Monotonic counter kept exactly in JS; DOM published on first and every 15th tick.
  // No string/closure allocation on ticks that do not publish.
  function sceneWaterNextSeq(mount: SceneWaterMount, prop: SceneWaterSeqProp, suffix: string): number {
    const current = Number(mount[prop]);
    const next = (Number.isFinite(current) ? current : 0) + 1;
    mount[prop] = next;
    if (next === 1 || next % 15 === 0) sceneWaterSetAttr(mount, suffix, String(next));
    return next;
  }

  function publishSceneWaterStateSnapshot(mount: any, sceneState: any) {
    if (!mount || typeof mount.setAttribute !== "function") return;
    const systems = Array.isArray(sceneState && sceneState.waterSystems) ? sceneState.waterSystems : [];
    let objectSystems = 0;
    let roundedSystems = 0;
    let causticSystems = 0;
    let reflectionSystems = 0;
    let refractionSystems = 0;
    let activeObject = "";
    let poolShape = "";
    let cornerRadius = 0;
    let poolWidth = 0;
    let poolHeight = 0;
    let poolLength = 0;
    systems.forEach(function(system: any, index: any) {
      if (!system || typeof system !== "object") return;
      const shape = String(system.poolShape || "");
      const rounded = shape.toLowerCase().indexOf("rounded") >= 0 && sceneNumber(system.cornerRadius, 0) > 0.0001;
      const objectKind = String(system.objectKind || system.activeObject || "").toLowerCase();
      const hasObject = objectKind !== "" && objectKind !== "none" && objectKind !== "null";
      if (hasObject) objectSystems += 1;
      if (rounded) roundedSystems += 1;
      if (system.caustics) causticSystems += 1;
      if (system.reflection) reflectionSystems += 1;
      if (system.refraction) refractionSystems += 1;
      if (index === 0) {
        activeObject = String(system.activeObject || system.objectKind || "");
        poolShape = shape;
        cornerRadius = sceneNumber(system.cornerRadius, 0);
        poolWidth = sceneNumber(system.poolWidth, 0);
        poolHeight = sceneNumber(system.poolHeight, 0);
        poolLength = sceneNumber(system.poolLength, 0);
      }
    });
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-systems", String(systems.length));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-object-systems", String(objectSystems));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-rounded-systems", String(roundedSystems));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-caustic-systems", String(causticSystems));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-reflection-systems", String(reflectionSystems));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-refraction-systems", String(refractionSystems));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-active-object", activeObject);
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-pool-shape", poolShape);
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-corner-radius", String(cornerRadius));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-pool-width", String(poolWidth));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-pool-height", String(poolHeight));
    mount.setAttribute(SCENE_WATER_ATTR_PREFIX + "state-pool-length", String(poolLength));
  }

  function sceneWaterSystemsPaused(sceneState: any) {
    const systems = Array.isArray(sceneState && sceneState.waterSystems) ? sceneState.waterSystems : [];
    return systems.length > 0 && systems.every(function(system: any) {
      return sceneBool(system && system.paused, false);
    });
  }

  // Keep the always-on water proof surface deliberately small. These four
  // attributes are sufficient for release probes to distinguish a working,
  // advancing renderer from an unsupported, paused, or suspended scene. The
  // much larger shader/source diagnostics remain behind the debug flag below.
  function publishSceneWaterLifecycleState(mount: any, sceneState: any, lifecycle: any, disposed: any) {
    if (!mount || typeof mount.setAttribute !== "function") return;
    const systems = Array.isArray(sceneState && sceneState.waterSystems) ? sceneState.waterSystems : [];
    if (!systems.length) return;
    const paused = sceneWaterSystemsPaused(sceneState);
    const pageVisible = lifecycle ? lifecycle.pageVisible !== false : true;
    const inViewport = lifecycle ? lifecycle.inViewport !== false : true;
    let state = "running";
    if (disposed) state = "disposed";
    else if (!pageVisible) state = "page-hidden";
    else if (!inViewport) state = "offscreen";
    else if (paused) state = "paused";
    sceneWaterSetAttr(mount, "paused", paused ? "true" : "false");
    sceneWaterSetAttr(mount, "lifecycle", state);
  }

  function publishSceneWaterRendererState(mount: any, sceneState: any, renderer: any, reason: any) {
    if (!mount || typeof mount.setAttribute !== "function") return;
    const systems = Array.isArray(sceneState && sceneState.waterSystems) ? sceneState.waterSystems : [];
    if (!systems.length) return;
    const active = Boolean(renderer && (renderer.kind === "webgpu" || renderer.kind === "webgl"));
    sceneWaterSetAttr(mount, "renderer", active ? "active" : "unsupported");
    const unsupportedReason = active ? "" : (reason || "water-renderer-unavailable");
    sceneWaterSetAttr(mount, "unsupported-reason", unsupportedReason);
  }

  function recordSceneWaterFrame(mount: any, bundle: any, sceneTime: number, outcome?: unknown) {
    if (outcome === "submitted") recordOceanWater(mount, bundle, sceneTime);
    if (!mount || typeof mount.setAttribute !== "function" || !bundle ||
        !Array.isArray(bundle.waterSystems) || bundle.waterSystems.length === 0) return;
    // Keep the exact counter in JS for probes while publishing to DOM at 4 Hz
    // on a 60 FPS scene. This preserves a monotonic liveness signal without a
    // style/MutationObserver-visible attribute write on every frame.
    sceneWaterNextSeq(mount, "__gosxScene3DWaterFrameSeq", "frame-seq");
    const advancesSimulation = bundle.waterSystems.some(function(system: any) {
      return !sceneBool(system && system.paused, false);
    });
    if (!advancesSimulation) return;
    sceneWaterNextSeq(mount, "__gosxScene3DWaterSimulationSeq", "simulation-seq");
  }

  // recordOceanWater keeps the drawn water's frame for a host that asked for it (Scene3D.OceanWater in Go): the origin and wave time the
  // renderer used for the frame it just drew, in the Float64Array the handle's oceanWater() made. Nothing runs until a host asks. A spectral
  // sea reports the FFT graph's own values (ocean-fft.ts fill()); a Gerstner sea, plain or the fallback of a graph that could not run,
  // has no drift and runs on the scene clock. Layout: scene.OceanWaterIdx* in scene/ocean_water.go. Only frames the renderer submitted count. A worker host gets the record as a
  // message through a sink (the page half of engine-worker.ts).
  function recordOceanWater(mount: any, bundle: any, sceneTime: number) {
    const w = mount && mount.__gosxOceanWater;
    if (!w || !bundle || !bundle.environment || !bundle.environment.ocean) return;
    const api = window.__gosx_scene3d_ocean_fft_api;
    if (!(api && api.fill(w))) {
      w[1] = sceneTime; w[2] = w[3] = w[4] = w[6] = w[7] = w[9] = 0; w[5] = 1;
      const query = window.__gosx_scene3d_ocean_query; // the Gerstner sea's heights for a host's probe come from the CPU query
      if (w[10] > 0) { if (query && query.probe) query.probe(w, bundle.environment.ocean, sceneTime, w[0] + 1, typeof sceneLowHardware === "function" && sceneLowHardware() ? "low" : "high"); else ensureSceneGatedFeatureLoaded("ocean-query", "gosxScene3dOceanQueryUrl", "").catch(function() {}); }
    }
    w[8] = performance.timeOrigin + performance.now(); w[0]++;
    if (mount.__gosxOceanWaterSinks) mount.__gosxOceanWaterSinks.forEach(function(sink: any) { sink(w); });
  }

  // Shared bundle/state list resolution. Bundle array wins; with useState the
  // state fallback applies (postEffects: array-only, others: collection);
  // otherwise empty. Returns the bundle array by reference (no copy).
  type SceneDebugListEntry = { kind?: unknown; type?: unknown; mode?: unknown; castShadow?: unknown; shadowSize?: unknown };
  function sceneDebugList(bundle: Record<string, unknown> | null | undefined, state: Record<string, unknown> | null | undefined, name: string, useState: boolean): SceneDebugListEntry[] {
    const bundleValue = bundle ? bundle[name] : undefined;
    if (Array.isArray(bundleValue)) return bundleValue as SceneDebugListEntry[];
    if (!useState) return [];
    const stateValue: unknown = state ? state[name] : undefined;
    return (name === "postEffects" ? (Array.isArray(stateValue) ? stateValue : []) : sceneDebugCollectionArray(stateValue)) as SceneDebugListEntry[];
  }
  function sceneDebugCount(bundle: Record<string, unknown> | null | undefined, state: Record<string, unknown> | null | undefined, name: string, useState: boolean): number {
    const bundleValue = bundle ? bundle[name] : undefined;
    if (Array.isArray(bundleValue)) return bundleValue.length;
    if (!useState) return 0;
    const stateValue: unknown = state ? state[name] : undefined;
    return name === "postEffects" ? (Array.isArray(stateValue) ? stateValue.length : 0) : sceneDebugCollectionArray(stateValue).length;
  }

  function sceneDebugBundleCounts(bundle: any, state: any) {
    const meshObjects = sceneDebugCount(bundle, state, "meshObjects", false);
    const worldObjects = sceneDebugCount(bundle, state, "objects", false);
    const points = sceneDebugCount(bundle, state, "points", false);
    const instancedMeshes = sceneDebugCount(bundle, state, "instancedMeshes", false);
    const instancedGLBMeshes = sceneDebugCount(bundle, state, "instancedGLBMeshes", false);
    const computeParticles = sceneDebugCount(bundle, state, "computeParticles", false);
    const waterSystems = sceneDebugCount(bundle, state, "waterSystems", false);
    const surfaces = sceneDebugCount(bundle, state, "surfaces", false);
    const lines = sceneDebugCount(bundle, state, "lines", false);
    const labels = sceneDebugCount(bundle, state, "labels", true);
    const sprites = sceneDebugCount(bundle, state, "sprites", true);
    const html = sceneDebugCount(bundle, state, "html", true);
    const lights = sceneDebugCount(bundle, state, "lights", true);
    const postEffects = sceneDebugCount(bundle, state, "postEffects", true);
    const materials = sceneDebugCount(bundle, state, "materials", false);
    return {
      meshObjects,
      worldObjects,
      points,
      instancedMeshes,
      instancedGLBMeshes,
      computeParticles,
      waterSystems,
      surfaces,
      lines,
      labels,
      sprites,
      html,
      lights,
      postEffects,
      materials,
      drawCalls: meshObjects + worldObjects + points + instancedMeshes + instancedGLBMeshes + computeParticles + waterSystems + surfaces + lines + postEffects,
      worldVertexCount: Math.max(0, Math.floor(sceneNumber(bundle && bundle.worldVertexCount, 0))),
      worldMeshVertexCount: Math.max(0, Math.floor(sceneNumber(bundle && bundle.worldMeshVertexCount, 0))),
    };
  }

  function sceneDebugFeatureMatrix(bundle: any, state: any, rendererKind: any) {
    const features: Record<string, any> = {};
    sceneDebugAddFeature(features, sceneDebugKindFeature("backend", rendererKind, ""), 1);
    const objects = []
      .concat(Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [])
      .concat(sceneDebugCollectionArray(state && state.objects));
    for (let i = 0; i < objects.length; i += 1) {
      sceneDebugAddFeature(features, sceneDebugKindFeature("geometry", objects[i] && objects[i].kind, "mesh"), 1);
    }
    const instanced = sceneDebugList(bundle, state, "instancedMeshes", true);
    for (let i = 0; i < instanced.length; i += 1) {
      sceneDebugAddFeature(features, "geometry.instancedMesh", 1);
      sceneDebugAddFeature(features, sceneDebugKindFeature("geometry", instanced[i] && instanced[i].kind, "instanced"), 1);
    }
    sceneDebugAddFeature(features, "geometry.points", sceneDebugCount(bundle, state, "points", false));
    sceneDebugAddFeature(features, "geometry.lines", sceneDebugCount(bundle, state, "lines", false));
    sceneDebugAddFeature(features, "geometry.surface", sceneDebugCount(bundle, state, "surfaces", false));
    sceneDebugAddFeature(features, "particles.compute", sceneDebugCount(bundle, state, "computeParticles", false));
    sceneDebugAddFeature(features, "water.simulation", sceneDebugCount(bundle, state, "waterSystems", false));
    const html = sceneDebugList(bundle, state, "html", true);
    for (let i = 0; i < html.length; i += 1) {
      const mode = String(html[i] && html[i].mode || "dom").trim().toLowerCase() || "dom";
      sceneDebugAddFeature(features, "html." + mode, 1);
    }
    const lights = sceneDebugList(bundle, state, "lights", true);
    for (let i = 0; i < lights.length; i += 1) {
      sceneDebugAddFeature(features, sceneDebugKindFeature("lighting", lights[i] && lights[i].kind, "light"), 1);
      if ((lights[i] && lights[i].castShadow) || sceneNumber(lights[i] && lights[i].shadowSize, 0) > 0) {
        sceneDebugAddFeature(features, "lighting.shadows", 1);
      }
    }
    const postEffects = sceneDebugList(bundle, state, "postEffects", true);
    for (let i = 0; i < postEffects.length; i += 1) {
      sceneDebugAddFeature(features, sceneDebugKindFeature("postfx", postEffects[i] && (postEffects[i].kind || postEffects[i].type), "unknown"), 1);
    }
    return features;
  }

  function sceneDebugDiagnostics(mount: any, rendererKind: any, rendererDiagnostics: any) {
    const diagnostics: any[] = [{
      severity: "info",
      code: "scene.backend.selected",
      message: rendererKind ? "Scene3D renderer selected" : "Scene3D renderer not selected",
      backend: rendererKind || "",
    }];
    const fallback = sceneDebugAttr(mount, "data-gosx-scene3d-renderer-fallback");
    if (fallback) {
      diagnostics.push({
        severity: "warn",
        code: "scene.backend.fallback",
        message: "Scene3D renderer fallback is active",
        backend: rendererKind || "",
        data: { reason: fallback },
      });
    }
    const webgpuError = sceneDebugAttr(mount, "data-gosx-scene3d-webgpu-last-error");
    if (webgpuError) {
      diagnostics.push({
        severity: "error",
        code: "scene.webgpu.render_error",
        message: webgpuError,
        backend: "webgpu",
      });
    }
    const customFallback = sceneDebugAttr(mount, "data-gosx-scene3d-webgpu-custom-material-fallback-reason");
    if (customFallback) {
      diagnostics.push({
        severity: "warn",
        code: "scene.shader.compile_error",
        message: "Custom material fell back to the standard WebGPU material path",
        backend: "webgpu",
        data: { reason: customFallback },
      });
    }
    if (rendererDiagnostics && rendererDiagnostics.ready === false) {
      diagnostics.push({
        severity: "warn",
        code: "scene.webgpu.not_ready",
        message: "WebGPU diagnostics report the device is not ready",
        backend: "webgpu",
      });
    }
    return diagnostics;
  }

  function sceneDebugHTMLTextureStats(labelLayer: any) {
    return {
      count: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-count"),
      ready: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-ready"),
      bytes: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-bytes"),
      capBytes: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-cap-bytes"),
      overBudget: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-over-budget"),
      dirty: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-dirty"),
      dirtyBytes: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-dirty-bytes"),
      pendingUploadBytes: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-upload-pending-bytes"),
      disposed: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-disposed"),
      disposedBytes: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-disposed-bytes"),
      revision: sceneDebugAttrNumber(labelLayer, "data-gosx-scene-html-texture-revision"),
    };
  }

  function sceneDebugGPUResources(mount: any, canvas: any, renderer: any, bundle: any, viewport: any, labelLayer: any, rendererDiagnostics: any) {
    const counts = sceneDebugBundleCounts(bundle, null);
    const htmlTextures = sceneDebugHTMLTextureStats(labelLayer);
    const webgpuStats = mount && mount.__gosxScene3DWebGPUStats ? mount.__gosxScene3DWebGPUStats : null;
    return {
      backend: renderer && renderer.kind ? renderer.kind : "",
      canvas: {
        width: canvas && canvas.width ? canvas.width : 0,
        height: canvas && canvas.height ? canvas.height : 0,
        cssWidth: sceneNumber(viewport && viewport.cssWidth, 0),
        cssHeight: sceneNumber(viewport && viewport.cssHeight, 0),
        devicePixelRatio: sceneNumber(viewport && viewport.devicePixelRatio, 1),
      },
      drawCalls: counts.drawCalls,
      materials: counts.materials,
      meshObjects: counts.meshObjects,
      worldObjects: counts.worldObjects,
      points: counts.points,
      instancedMeshes: counts.instancedMeshes,
      surfaces: counts.surfaces,
      lines: counts.lines,
      postEffects: counts.postEffects,
      htmlTextures,
      webgpu: {
        stats: sceneDebugClone(webgpuStats, 3),
        diagnostics: sceneDebugClone(rendererDiagnostics, 3),
      },
    };
  }

  // sceneWebGLRendererLooksMasked: true for the well-known generic
  // placeholder strings a browser substitutes for gl.VENDOR/gl.RENDERER
  // when it hasn't (yet) unmasked the plain query — "Generic Renderer" /
  // "Mozilla" (Firefox privacy.resistFingerprinting-style masking),
  // "WebKit WebGL" (Safari) — or empty. Real GPU/driver strings never
  // match these exactly.
  function sceneWebGLRendererLooksMasked(text: any) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return true;
    const lowered = trimmed.toLowerCase();
    return lowered === "generic renderer" || lowered === "webkit webgl" || lowered === "mozilla" || lowered === "webgl";
  }

  function sceneReadWebGLRendererMetadata(gl: any) {
    if (!gl || typeof gl.getParameter !== "function") {
      return { vendor: "", renderer: "" };
    }
    let vendor = "";
    let renderer = "";
    // Try the plain (unextended) query FIRST — modern engines increasingly
    // return the real, unmasked string here directly. Firefox has
    // deprecated WEBGL_debug_renderer_info in favor of this and logs
    // "WEBGL_debug_renderer_info is deprecated in Firefox and will be
    // removed. Please use RENDERER." to the console every time the
    // extension is requested — even when the answer it gives is never used
    // downstream — so querying it unconditionally (the old behavior here)
    // spammed that warning on every WebGL mount in Firefox.
    try {
      vendor = String(gl.getParameter(gl.VENDOR) || "").trim();
    } catch (_error) {
      vendor = "";
    }
    try {
      renderer = String(gl.getParameter(gl.RENDERER) || "").trim();
    } catch (_error) {
      renderer = "";
    }
    // Fall back to the debug extension ONLY when the plain query came back
    // masked/empty — older engines that still mask gl.VENDOR/gl.RENDERER
    // by default need it; anything that already returned a real string
    // skips the (deprecated-on-Firefox) extension call entirely.
    if (sceneWebGLRendererLooksMasked(vendor) || sceneWebGLRendererLooksMasked(renderer)) {
      try {
        const debugInfo = typeof gl.getExtension === "function"
          ? gl.getExtension("WEBGL_debug_renderer_info")
          : null;
        if (debugInfo) {
          const unmaskedVendor = String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) || "").trim();
          const unmaskedRenderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || "").trim();
          if (unmaskedVendor) vendor = unmaskedVendor;
          if (unmaskedRenderer) renderer = unmaskedRenderer;
        }
      } catch (_error) {
        // Keep whatever the plain query returned.
      }
    }
    return {
      vendor: vendor.trim(),
      renderer: renderer.trim(),
    };
  }

  function sceneWebGLRendererLooksSoftware(metadata: any) {
    const vendor = metadata && typeof metadata.vendor === "string" ? metadata.vendor : "";
    const renderer = metadata && typeof metadata.renderer === "string" ? metadata.renderer : "";
    const text = (vendor + " " + renderer).trim().toLowerCase();
    if (!text) {
      return false;
    }
    return text.indexOf("swiftshader") !== -1
      || text.indexOf("llvmpipe") !== -1
      || text.indexOf("softpipe") !== -1
      || text.indexOf("lavapipe") !== -1
      || text.indexOf("software") !== -1
      || text.indexOf("microsoft basic render") !== -1
      || text.indexOf("basic render driver") !== -1;
  }

  function sceneProbeWebGLRenderer() {
    if (typeof window === "undefined" || typeof document === "undefined" || !document || typeof document.createElement !== "function") {
      return { available: false, software: false, vendor: "", renderer: "" };
    }
    window.__gosx = window.__gosx || {};
    if (window.__gosx.scene3dWebGLProbe) {
      return window.__gosx.scene3dWebGLProbe;
    }
    const probeCanvas = document.createElement("canvas");
    let gl = null;
    try {
      if (probeCanvas && typeof probeCanvas.getContext === "function") {
        const probeOptions = {
          alpha: false,
          antialias: false,
          preserveDrawingBuffer: false,
          powerPreference: "low-power",
        };
        gl =
          probeCanvas.getContext("webgl2", probeOptions) ||
          probeCanvas.getContext("webgl", probeOptions) ||
          probeCanvas.getContext("experimental-webgl", probeOptions);
      }
      const metadata = sceneReadWebGLRendererMetadata(gl);
      window.__gosx.scene3dWebGLProbe = {
        available: Boolean(gl),
        software: sceneWebGLRendererLooksSoftware(metadata),
        vendor: metadata.vendor,
        renderer: metadata.renderer,
      };
    } catch (_error) {
      window.__gosx.scene3dWebGLProbe = { available: false, software: false, vendor: "", renderer: "" };
    }
    return window.__gosx.scene3dWebGLProbe;
  }

  function sceneRequiresWebGL(props: any) {
    return sceneBool(props && props.requireWebGL, false);
  }

  function sceneForcesWebGL(props: any) {
    return sceneBool(props && props.forceWebGL, false) ||
      (typeof window !== "undefined" && (
        window.__gosx_scene3d_force_webgl === true ||
        (typeof window.__gosx_scene3d_force_webgl_requested === "function" && window.__gosx_scene3d_force_webgl_requested())
      ));
  }

  function scenePrefersWebGPU(props: any) {
    if (!props) return false;
    const has = (k: string) => Object.prototype.hasOwnProperty.call(props, k);
    if (has("preferWebGPU") || has("preferWebgpu")) return sceneBool(has("preferWebGPU") ? props.preferWebGPU : props.preferWebgpu, false);
    return Boolean((props.scene?.deformables || props.deformables)?.some((d: any) => d && d.enabled !== false));
  }

  function sceneWebGPUOptions(props: any, capability: any) {
    const caps = capability && typeof capability === "object" ? capability : {};
    const requestedSamples = Math.max(0, Math.floor(sceneNumber(props && props.msaaSamples, 0)));
    const tierAllowsMSAA = caps.tier === "full" && !caps.lowPower && !caps.reducedData;
    const antialias = requestedSamples === 0
      ? sceneBool(props && props.antialias, tierAllowsMSAA)
      : requestedSamples > 1;
    return {
      antialias,
      msaaSamples: antialias ? 4 : 1,
      powerPreference: sceneWebGPUPowerPreference(props && (props.webgpuPowerPreference || props.webGPUPowerPreference || props.webgpuAdapterPowerPreference || props.webGPUAdapterPowerPreference)),
      presentation: sceneWebGPUPresentationOptions(props),
    };
  }

  function sceneWebGPUPresentationOptions(props: any) {
    // CanvasAlpha decides for both backends; the WebGPU spelling overrides it.
    const canvasAlphaMode = props && props.canvasAlpha === false ? "opaque" : "";
    const alphaMode = sceneWebGPUAlphaMode(props && (props.webgpuAlphaMode || props.webGPUAlphaMode || props.webgpuCanvasAlphaMode || props.webGPUCanvasAlphaMode) || canvasAlphaMode);
    const colorSpace = sceneWebGPUColorSpace(props && (props.webgpuColorSpace || props.webGPUColorSpace));
    const toneMappingMode = sceneWebGPUToneMappingMode(props && (props.webgpuToneMapping || props.webGPUToneMapping || props.webgpuToneMappingMode || props.webGPUToneMappingMode));
    return {
      alphaMode,
      colorSpace,
      toneMappingMode,
    };
  }

  function sceneWebGPUAlphaMode(value: any) {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized === "opaque" || normalized === "premultiplied") {
      return normalized;
    }
    return "premultiplied";
  }

  function sceneWebGPUColorSpace(value: any) {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized === "display-p3" || normalized === "srgb") {
      return normalized;
    }
    return "srgb";
  }

  function sceneWebGPUToneMappingMode(value: any) {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized === "extended" || normalized === "standard") {
      return normalized;
    }
    return "";
  }

  function sceneWebGPUPowerPreference(value: any) {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized === "high-performance" || normalized === "low-power") {
      return normalized;
    }
    return "";
  }

  function sceneWebGPUUnsupportedLineStyle(entry: any) {
    if (!entry || typeof entry !== "object") {
      return false;
    }
    const material = entry.material && typeof entry.material === "object" ? entry.material : null;
    const materialKind = String(entry.materialKind || entry.kind || material && material.kind || "").toLowerCase();
    return entry.lineDash === true ||
      material && material.lineDash === true ||
      materialKind === "line-dashed" ||
      materialKind === "dashed";
  }

  function sceneWebGPUUnsupportedLineCollection(list: any) {
    if (!Array.isArray(list)) {
      return false;
    }
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (!entry || typeof entry !== "object") {
        continue;
      }
      if (sceneWebGPUUnsupportedLineStyle(entry)) {
        return true;
      }
      if (Array.isArray(entry.children) && sceneWebGPUUnsupportedLineCollection(entry.children)) {
        return true;
      }
    }
    return false;
  }

  function sceneWebGPUUnsupportedLineBundle(source: any) {
    const dashes = source && source.worldLineDashes;
    if (dashes && typeof dashes.length === "number") {
      for (let i = 0; i < dashes.length; i += 1) {
        if (dashes[i]) {
          return true;
        }
      }
    }
    return false;
  }

  function sceneWebGPUFeatureGap(source: any) {
    const bc = sceneBackendCapsOf(source);
    if (bc && Array.isArray(bc.capable)) {
      return bc.capable.some(function(b: any) { return String(b).toLowerCase() === "webgpu"; }) ? "" : "backendcaps-excluded";
    }
    const root = source && typeof source === "object" ? source : {};
    const scene = root.scene && typeof root.scene === "object" ? root.scene : null;
    const candidates = scene ? [root, scene] : [root];
    if (sceneWebGPUUnsupportedLineBundle(root)) { return "line-styles"; }
    for (let i = 0; i < candidates.length; i += 1) {
      const item = candidates[i] || {};
      if (sceneWebGPUUnsupportedLineCollection(item.lines) || sceneWebGPUUnsupportedLineCollection(item.objects)) {
        return "line-styles";
      }
    }
    return "";
  }

  function sceneNeedsWebGLForWebGPUCoverage(source: any) {
    return sceneWebGPUFeatureGap(source) !== "";
  }

  function sceneBackendCapsOf(props: any) {
    if (!props || typeof props !== "object") return null;
    var s = props.scene;
    if (s && typeof s === "object" && s.backendCaps) return s.backendCaps;
    return props.backendCaps || null; // fallback if caller passes the scene object directly
  }

  function sceneBackendCapsAllowsKind(backendCaps: any, kind: any) {
    if (!backendCaps || !Array.isArray(backendCaps.capable)) return true;
    var wanted = String(kind || "").toLowerCase();
    if (wanted === "canvas") wanted = "canvas2d";
    if (wanted === "webgl2") wanted = "webgl";
    for (var i = 0; i < backendCaps.capable.length; i += 1) {
      var candidate = String(backendCaps.capable[i] || "").toLowerCase();
      if (candidate === "canvas") candidate = "canvas2d";
      if (candidate === "webgl2") candidate = "webgl";
      if (candidate === wanted) return true;
    }
    return false;
  }

function chooseSceneBackend(backendCaps: any, prefs: any, availability: any) {
    const avail = availability && typeof availability === "object" ? availability : {};
    const webgpuAvail = Boolean(avail.webgpu);
    const webglAvail = avail.webgl !== false;
    const workerRequested = Boolean(prefs && prefs.offscreenWorker === true);
    const workerAvailable = avail.offscreenWorker === true || (avail.offscreenWorker !== false &&
      typeof Worker !== "undefined" && typeof HTMLCanvasElement !== "undefined" &&
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function");
    const selectBackend = function(backend: string, fallbackReason: string, degraded: string[]) {
      if (!workerRequested) return { backend, fallbackReason, degraded };
      if (workerAvailable) {
        return { backend: backend === "webgpu" ? "webgpu-worker" : "webgl2-worker", fallbackReason, degraded };
      }
      return { backend, fallbackReason, degraded: Array.from(new Set(degraded.concat("offscreen-worker-unavailable"))) };
    };
    const declaredDegraded = backendCaps && backendCaps.degraded && typeof backendCaps.degraded === "object" ? backendCaps.degraded : {};
    const webglDegraded = Array.isArray(declaredDegraded.webgl) ? declaredDegraded.webgl.map(String) : [];
    if (prefs && (prefs.requireWebGL || prefs.forceWebGL)) { return selectBackend("webgl", "", webglDegraded); }
    if (prefs && prefs.preferCanvas) { return { backend: "canvas2d", fallbackReason: "", degraded: [] }; }
    if (!backendCaps || !Array.isArray(backendCaps.capable)) { return null; }
    const capable = backendCaps.capable;
    const degraded = declaredDegraded;
    const reasons = Array.isArray(backendCaps.reasons) ? backendCaps.reasons : [];
    let exclusionReason = "";
    for (let k = 0; k < reasons.length; k += 1) {
      const rk = reasons[k];
      if (rk && String(rk.excludes || "").toLowerCase() === "webgpu" && rk.feature) { exclusionReason = String(rk.feature); break; }
    }
    for (let i = 0; i < capable.length; i += 1) {
      const b = String(capable[i]).toLowerCase();
      if (b === "webgpu") {
        if (webgpuAvail) { return selectBackend("webgpu", "", Array.isArray(degraded["webgpu"]) ? degraded["webgpu"].map(String) : []); }
        continue;
      }
      if (b === "webgl" || b === "webgl2") {
        if (webglAvail) {
          const skipped = capable.slice(0, i).some(function(c: any) { return String(c).toLowerCase() === "webgpu"; });
          return selectBackend("webgl", skipped ? "webgpu-unavailable" : exclusionReason, webglDegraded);
        }
        continue;
      }
      if (b === "canvas2d" || b === "canvas") { return { backend: "canvas2d", fallbackReason: "", degraded: [] }; }
    }
    return { backend: null, fallbackReason: exclusionReason || "no-capable-backend", degraded: [] };
  }

// The WebGL2 renderer draws these effects and lens glare from screen-fx.ts,
// which a page lists only for a scene that declares them. That chunk adds
// outputs to the mesh shaders as they compile, so a renderer built without it
// is replaced once the chunk has arrived.
function sceneScreenFXLoader(sceneState: any, current: () => any, replace: () => void) {
  let tried: any = null;
  return function() {
    const renderer = current();
    if (renderer === tried || renderer?.kind !== "webgl" || renderer.screenFX) return;
    const optics = sceneState.environment?.optics;
    if (!(optics?.glare === true && optics.enabled === true) && !sceneState.postEffects?.some((e: any) => /^(ssao|gtao|ssr|wboit)$/.test(e?.kind))) return;
    tried = renderer;
    ensureSceneGatedFeatureLoaded("screen-fx", "gosxScene3dScreenFxUrl", "/gosx/bootstrap-feature-scene3d-screen-fx.js", true).then(function() {
      if (current() !== renderer) return;
      replace();
      tried = current();
    }, function() {}); // the loader has reported it
  };
}

// A frame drawn before one of these files is there lacks the ribbons, crowds or splats,
// and a still scene draws no other frame. Ask for one when the file arrives.
// The mount calls the result every frame; each file is looked at once.
function sceneLateContentRedraw(sceneState: any, redraw: (reason: string) => void) {
  const settled = new Set<string>();
  const need = (kind: string, key: string) => {
    settled.add(kind);
    if (sceneGatedFeatureAPI(kind)) return;
    ensureSceneGatedFeatureLoaded(kind, key, "", true).then(() => redraw(kind + "-ready"), function() {}); // the loader has reported a failure
  };
  return function() {
    if (sceneState.ribbons?.size > 0 && !settled.has("ribbon")) need("ribbon", "gosxScene3dRibbonUrl");
    if (sceneState.environment?.crowds?.length > 0 && !settled.has("crowd")) need("crowd", "gosxScene3dCrowdUrl");
    if (sceneState.splats?.length > 0 && !settled.has("splat")) need("splat", "gosxScene3dSplatUrl");
  };
}

// Temporal anti-aliasing builds its picture from several shifted frames. The first
// 8 after a change clear away what moved. The next 32, four rounds of the shortest
// jitter sequence, count equally, so the picture ends the same every time. A slow
// device stops at the end of the first round after 2 seconds, and after 4 in any case.
const SCENE_TEMPORAL_CLEAR_FRAMES = 8, SCENE_TEMPORAL_FRAMES = 40, SCENE_TEMPORAL_MS = 2000;

// A still scene draws only when something changed. The mount calls the result with
// each frame's reason. It asks for another frame when content arrived late or the
// anti-aliasing is unfinished, and returns how many equal frames are in the history.
// The path tracer and global illumination ask for theirs through the renderer.
// Nothing moves in those frames, so they never lower the quality (_settling).
function sceneStillFrames(sceneState: any, effects: () => any[] | undefined, still: () => boolean, redraw: (reason: string) => void) {
  const redrawForLateContent = sceneLateContentRedraw(sceneState, redraw);
  let drawn = 0, since = 0;
  return function(reason: any): number {
    redrawForLateContent();
    sceneState._settling = reason === "temporal-settle" && still();
    drawn = sceneState._settling ? drawn + 1 : 0;
    if (!drawn) since = sceneNowMilliseconds();
    const temporal = sceneState.environment?.taau?.enabled || effects()?.some((e: any) => e.kind === "taa" || e.kind === "taau");
    if (!temporal || !still()) return 0;
    const spent = (sceneNowMilliseconds() - since) / SCENE_TEMPORAL_MS;
    const late = spent > 2 || (spent > 1 && drawn > SCENE_TEMPORAL_CLEAR_FRAMES && drawn % 8 === 0);
    if (drawn < SCENE_TEMPORAL_FRAMES && !late) redraw("temporal-settle");
    return Math.max(0, drawn - SCENE_TEMPORAL_CLEAR_FRAMES);
  };
}

// A live event can switch on a setting that needs its own chunk. Ask for it
// once, and redraw when it arrives so a still scene shows the effect.
function sceneEnvironmentChunkLoader(sceneState: any, mount: any, loaded: () => void) {
  const asked = new Set<string>();
  return function() {
    const added = { environment: sceneState.environment };
    const keys = sceneDetectLazyChunks(added);
    if (keys.every((key: string) => asked.has(key))) return;
    keys.forEach((key: string) => asked.add(key));
    sceneLoadLazyChunks(added, { mount }).then(loaded);
  };
}
