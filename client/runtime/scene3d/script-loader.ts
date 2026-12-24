// Shared Scene3D chunk loading: versioned URLs, CSP policy, coalescing and retry.
var sceneGatedFeaturePromises = Object.create(null), sceneGatedFeatureReported = Object.create(null);

function loadSceneClusteredLights() {
  return ensureSceneGatedFeatureLoaded("clustered-lights", "gosxScene3dClusteredLightsUrl", "/gosx/bootstrap-feature-scene3d-clustered-lights.js", true);
}

function resolveSceneSubFeatureURL(datasetKey: string, fallback: string) {
  try {
    var tag = document.querySelector<HTMLScriptElement>('script[data-gosx-script="feature-scene3d"]') || document.querySelector<HTMLScriptElement>('script[data-gosx-script="bootstrap"]');
    if (tag && tag.dataset && tag.dataset[datasetKey]) {
      return tag.dataset[datasetKey];
    }
  } catch (_e) {}
  return fallback;
}

// The page lists the chunks its scene uses. One switched on later is looked up
// in the index the scene script names; concurrent callers share one fetch, and
// a failed fetch may be tried again. A caller that asks before it knows the
// scene needs the chunk passes listedOnly and never fetches the index.
// GoSX's own server publishes the index. A program with its own file server may
// answer 404, or its page for every unknown path: its chunks then have their
// source names beside the scene script. An index from another host is checked
// against its hash, and so are its chunks, so there a missing one is an error.
const sceneChunkIndexLoads: Record<string, Promise<any> | null> = {};

function sceneChunkAddress(key: string): Promise<{ url: string; integrity: string } | null> {
  const index = resolveSceneSubFeatureURL("gosxScene3dChunksUrl", "");
  if (!index) return Promise.resolve(null);
  const integrity = resolveSceneSubFeatureURL("gosxScene3dChunksIntegrity", "");
  const load = sceneChunkIndexLoads[index] || (sceneChunkIndexLoads[index] = fetch(index, integrity ? { integrity } : {})
    .then(function(response: any) {
      if (response.ok) return integrity ? response.json() : response.json().catch((): any => null);
      if (integrity || response.status !== 404) throw new Error("HTTP " + response.status);
      return null;
    })
    .catch(function(error: any) {
      sceneChunkIndexLoads[index] = null;
      throw new Error("failed to load the chunk index for scene3d-" + key + ": " + (error?.message || error));
    }));
  return load.then(function(entries: any) {
    const folder = index.slice(0, index.lastIndexOf("/") + 1);
    if (!entries) {
      sceneChunkIndexLoads[index] = null;
      return { url: folder + "bootstrap-feature-scene3d-" + key + ".js", integrity: "" };
    }
    const entry = entries[key];
    if (!entry) return null;
    let url = entry[0].includes("/") ? entry[0] : folder + entry[0];
    if (!entry[0].includes("/") && index.startsWith("blob:")) {
      const assets = typeof window !== "undefined" ? (window as any).gosxSingleFileAssets : null;
      if (typeof assets?.resolveSibling === "function") {
        try {
          const resolved = assets.resolveSibling(index, entry[0]);
          if (!resolved) throw new Error("unresolved sibling");
          url = resolved;
        } catch (error: any) {
          throw new Error("failed to resolve chunk for scene3d-" + key + ": " + (error?.message || error));
        }
      }
    }
    return { url, integrity: entry[1] };
  });
}

function sceneGatedFeatureAPI(kind: string) {
  if (kind === "experience") return window.__gosx_runtime_api.scene3DExperience;
  if (kind === "command") return window.__gosx_scene3d_command_bridge;
  if (kind === "timeline" || kind === "particle-burst") return window.__gosx_scene3d_api?.[kind];
  return kind === "decompress" ? (sceneDecompressAPIFunction("sceneDecompressProps") && window.__gosx_scene3d_api) : kind === "zoom" ? window.__gosx_runtime_api.scene3DZoom : window["__gosx_scene3d_" + kind.replace(/-/g, "_") + "_api"];
}

// A chunk the scene needs but cannot get is reported once per chunk, by name,
// through the runtime issue list: always for a failed fetch or integrity check
// or a missing API, and for a missing URL when the caller passes required
// (it checked the scene content first). Some callers ask speculatively and
// read "not advertised" as "not needed". Callers that draw without the chunk
// still catch the rejection, so the report is what makes the failure visible.
function sceneGatedFeatureFailed(name: string, url: string, error: any) {
  if (!sceneGatedFeatureReported[name]) {
    sceneGatedFeatureReported[name] = true;
    const message = String(error && error.message || error);
    console.error("[gosx] " + message + (url ? " (" + url + ")" : ""));
    window.__gosx?.reportIssue?.({ scope: "scene3d", type: "chunk", component: "GoSXScene3D", ref: name, source: url, message, error, fallback: "none" });
  }
  return Promise.reject(error);
}

function ensureSceneGatedFeatureLoaded(kind: string, datasetKey: string, fallback: string, required?: boolean, listedOnly?: boolean) {
  const api = sceneGatedFeatureAPI(kind);
  if (api) return Promise.resolve(api);
  if (sceneGatedFeaturePromises[kind]) return sceneGatedFeaturePromises[kind];
  const name = "scene3d-" + kind, listed = resolveSceneSubFeatureURL(datasetKey, "");
  // Each renderer asks for the lighting chunk as it loads, needed or not.
  if (!listed && !listedOnly && kind !== "selena-lighting" && resolveSceneSubFeatureURL("gosxScene3dChunksUrl", "")) {
    return sceneGatedFeaturePromises[kind] = sceneChunkAddress(kind).then(function(found) {
      delete sceneGatedFeaturePromises[kind];
      return loadSceneGatedFeature(kind, found ? found.url : fallback, found ? found.integrity : "", required);
    }, function(error: any) {
      delete sceneGatedFeaturePromises[kind];
      return sceneGatedFeatureFailed(name, "", error);
    });
  }
  return loadSceneGatedFeature(kind, listed || fallback, resolveSceneSubFeatureURL(datasetKey.replace(/Url$/, "Integrity"), ""), required);
}

function loadSceneGatedFeature(kind: string, url: string, integrity: string, required?: boolean) {
  const name = "scene3d-" + kind;
  if (!url) { const missing = new Error(name + " chunk URL was not advertised"); return required ? sceneGatedFeatureFailed(name, "", missing) : Promise.reject(missing); }
  const promise = window.__gosx.host.scripts.load({
    src: url, role: "feature-" + name, async: false, parent: document.head, removeOnError: false,
    integrity,
    nonce: typeof gosxApplyCurrentScriptNonce === "function" ? gosxApplyCurrentScriptNonce : undefined,
    ready() {
      const loaded = sceneGatedFeatureAPI(kind);
      if (!loaded) throw new Error(name + " chunk loaded but did not publish API");
      return loaded;
    },
    failure(error: any) { return error?.message ? error : new Error("failed to load " + name + " chunk"); },
  });
  sceneGatedFeaturePromises[kind] = promise.catch(function(error: any) {
    delete sceneGatedFeaturePromises[kind];
    if (kind === "webgl" || kind === "webgpu") window["__gosx_scene3d_" + kind + "_feature_promise"] = null;
    return sceneGatedFeatureFailed(name, url, error);
  });
  return sceneGatedFeaturePromises[kind];
}
