// 30k — main initialization and bench-mode exports. Starts when the DOM is
// ready.
//
// Chunks: bootstrap.js only. This is the entry point of the monolith.
  // --------------------------------------------------------------------------
  // Main initialization
  // --------------------------------------------------------------------------

  // The monolith resolves its lazy video player through the shared script
  // loader. The selective engines factory receives a feature loader instead.
  const ensureBootstrapFeature = null;

  // pendingEngineReuseIDs stashes the current bootstrapPage() call's reuse
  // set for window.__gosx_runtime_ready to read — mirrors the pendingManifest
  // pattern above (window.__gosx_runtime_ready is invoked by the Go-WASM
  // binary itself once it finishes initializing, not by bootstrapPage
  // directly, so the reuse set can't just be a local variable / call
  // argument there). Reset unconditionally at the top of every bootstrapPage
  // call so a later plain call (e.g. a future page's initial load) never
  // sees a stale reuse set from a previous navigation. pendingIsNavigationBootstrap
  // records whether THIS call's ORIGINAL argument was a real Set, captured
  // before pendingEngineReuseIDs coerces a missing/non-Set argument away —
  // that original distinction is what tells a first page load apart from a
  // soft navigation (see mountAllEngines).
  let pendingEngineReuseIDs = new Set();
  let pendingIsNavigationBootstrap = false;

  async function bootstrapPage(reuseEngineIDs) {
    pendingIsNavigationBootstrap = reuseEngineIDs instanceof Set;
    const page = pendingEngineReuseIDs = pendingIsNavigationBootstrap ? reuseEngineIDs : new Set();
    refreshGosxEnvironmentState("bootstrap-page");
    refreshGosxDocumentState("bootstrap-page");
    mountManagedMotion(document.body || document.documentElement);
    mountManagedTextLayouts(document.body || document.documentElement);

    const manifest = loadManifest();
    if (!manifestHasEntries(manifest, "hubs")) await gosxHost.hubs.connectAll(manifest);
    if (!manifest) {
      // No manifest — pure server-rendered page, no islands to hydrate.
      pendingManifest = null;
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
      return;
    }
    // Inflate shaderLib refs in all entry props.scene objects before the manifest
    // is stashed or consumed. Downstream consumers (16a/16b/16) see inline fields
    // exactly as if the scene was never deduplicated.
    inflateManifestShaderLibs(manifest);
    initializeClientIdentity(manifest.clientIdentity);

    // Stash manifest for use when WASM signals readiness.
    pendingManifest = manifest;
    window.__gosx.ready = false;

    if (manifestNeedsRuntime(manifest)) {
      const ready = await hasRuntimeFor(manifest);
      if (pendingEngineReuseIDs !== page) return; // The next page came meanwhile.
      if (ready) {
        window.__gosx_runtime_ready();
      } else {
        await loadRuntime(manifest.runtime);
      }
    } else {
      if (manifestNeedsRuntimeBridge(manifest)) {
        console.error("[gosx] islands, compute islands, and hub bindings require manifest.runtime.path");
      }
      window.__gosx_runtime_ready(true);
      startKernelRuntime(manifest);
    }
  }

  function manifestNeedsRuntimeBridge(manifest) {
    return (manifest?.preview && gosxHost.relay?.isPreview?.())
      || (manifestHasEntries(manifest, "islands") && !gosxRuntime.loader.isAOTOnlyManifest(manifest))
      || manifestHasEntries(manifest, "computeIslands")
      || manifestHasEntries(manifest, "hubs")
      || Boolean(manifest && manifest.clientIdentity)
      || manifestNeedsVideoBridge(manifest)
      || manifestNeedsEngineInputBridge(manifest)
      || manifestNeedsSharedEngineRuntime(manifest);
  }

  function manifestNeedsRuntime(manifest) {
    return Boolean(manifestNeedsRuntimeBridge(manifest) && manifest.runtime && manifest.runtime.path);
  }

  function manifestNeedsEngineInputBridge(manifest) {
    if (!manifestHasEntries(manifest, "engines")) {
      return false;
    }
    return manifest.engines.some(function(entry) {
      const capabilities = capabilityList(entry);
      return capabilities.includes("keyboard") || capabilities.includes("pointer") || capabilities.includes("gamepad");
    });
  }

  function manifestNeedsSharedEngineRuntime(manifest) {
    if (!manifestHasEntries(manifest, "engines")) {
      return false;
    }
    return manifest.engines.some(engineUsesSharedRuntime);
  }

  // The load that startKernelRuntime started last, and whether it still runs.
  let kernelRuntime = null;
  let kernelRuntimeStarts = false;

  // A "kernel" engine runs no program, but it can call helpers of the Go
  // runtime. Scene3D does for materials that move. It works without them as
  // well, and picks them up when they come. So the page doesn't wait.
  function startKernelRuntime(manifest) {
    if (runtimeReady() || !manifest.runtime?.path || !manifest.engines?.some(entry => entry?.runtime === "kernel")) return;
    // The loader of engine surfaces starts a runtime of its own on a page load, with these helpers.
    if (!pendingIsNavigationBootstrap && document.querySelector("[data-gosx-engine-bytecode]") && hasScript("/surface/runtime.js")) return;
    kernelRuntimeStarts = true;
    kernelRuntime = gosxRuntime.loader.load(manifest.runtime, manifest)
      .catch(() => {}) // The loader reports the error.
      .then(() => { kernelRuntimeStarts = false; });
  }

  // Whether the page has the runtime that a manifest needs. The loader has one
  // load at a time, so a kernel runtime that is on its way comes first. It may
  // lack features that this manifest needs, such as those for hubs.
  async function hasRuntimeFor(manifest) {
    const kernel = kernelRuntime;
    await kernel;
    return runtimeReady() && (!kernel || gosxRuntime.loader.supports(manifest.runtime.featureMask));
  }

  function hasScript(part) {
    return Array.from(document.querySelectorAll("script[src]")).some(script => script.getAttribute("src").includes(part));
  }

  function manifestNeedsVideoBridge(manifest) {
    if (!manifestHasEntries(manifest, "engines")) {
      return false;
    }
    return manifest.engines.some(function(entry) {
      return entry && entry.kind === "video";
    });
  }

  function manifestHasEntries(manifest, key) {
    return Boolean(manifest && manifest[key] && manifest[key].length > 0);
  }

  // --------------------------------------------------------------------------
  // Manifest deltas from streamed deferred blocks
  // --------------------------------------------------------------------------

  // A ctx.DeferState / ctx.SuspenseState block can register islands, engines,
  // hubs and controllers after the page manifest has flushed. The server sends
  // them as a manifest of their own after the fragment, and the chunk script
  // calls window.__gosx.applyManifestDelta(delta), or queues the delta on
  // window.__gosx_manifest_deltas when this runtime has not booted yet.
  // Deltas apply one at a time, after the page's own boot has finished, so a
  // delta never mounts into a runtime that is still starting.
  let manifestDeltaTail = Promise.resolve();

  function applyManifestDelta(delta) {
    const page = goWASMEnginePageGeneration;
    manifestDeltaTail = manifestDeltaTail.then(function() {
      return mountManifestDelta(delta, page);
    }).catch(function(error) {
      console.error("[gosx] manifest delta failed:", error);
      window.__gosx?.reportIssue?.({ scope: "bootstrap", type: "manifest", source: "gosx-manifest-delta", message: "manifest delta failed: " + (error?.message || error), error, fallback: "server" });
    });
    return manifestDeltaTail;
  }

  async function mountManifestDelta(delta, page) {
    if (!delta || typeof delta !== "object") return;
    // A navigation takes the fragment away, so its delta ends as well.
    const gone = () => page !== goWASMEnginePageGeneration; // disposePage counts it up.
    // No time limit: a slow runtime download must not let the delta replace
    // the page's own pendingManifest.
    while (!window.__gosx.ready) await new Promise(function(resolve) { setTimeout(resolve, 25); });
    const needsRuntime = manifestNeedsRuntime(delta), ready = needsRuntime && await hasRuntimeFor(delta);
    if (gone()) return;
    inflateManifestShaderLibs(delta);
    if (needsRuntime && !ready) {
      // The page booted without the WASM runtime. Loading it fires
      // __gosx_runtime_ready, which mounts pendingManifest, so point that at
      // the delta; the page's own entries mounted without the runtime.
      pendingManifest = delta;
      pendingEngineReuseIDs = new Set();
      pendingIsNavigationBootstrap = false;
      await gosxRuntime.loader.load(delta.runtime, delta);
      return;
    }
    if (manifestNeedsRuntimeBridge(delta) && !runtimeReady()) {
      console.error("[gosx] islands, compute islands, and hub bindings require manifest.runtime.path");
      return;
    }
    if (needsRuntime) kernelRuntime = null; // From here on the runtime is the page's own.
    startKernelRuntime(delta);
    await mountAllEngines(delta, new Set(), false);
    await Promise.all([
      gosxHost.hydration.hydrateAll(delta),
      gosxHost.hubs.connectAll(delta),
      gosxHost.controllers.mountAll(delta),
    ]);
  }

  window.__gosx.applyManifestDelta = applyManifestDelta;
  if (Array.isArray(window.__gosx_manifest_deltas)) {
    const queuedDeltas = window.__gosx_manifest_deltas;
    window.__gosx_manifest_deltas = [];
    queuedDeltas.forEach(applyManifestDelta);
  }

  gosxHost.lifecycle = Object.assign(gosxHost.lifecycle || {}, { bootstrapPage, disposePage });
  gosxHostCompatibility.install("__gosx_bootstrap_page", bootstrapPage);
  gosxHostCompatibility.install("__gosx_dispose_page", disposePage);

  // Bench-mode exports. Activated only when window.__gosx_bench_exports
  // is set to true BEFORE the bundle runs. Zero runtime cost in production
  // — single boolean check per page load, never touches any function
  // reference unless the flag is on. The bench harness at
  // client/js/runtime.bench.js uses these to microbenchmark hot path
  // functions in isolation without standing up the full DOM mount surface.
  if (window.__gosx_bench_exports === true) {
    window.__gosx_bench = {
      // 10-runtime-scene-core.js
      sceneRenderCamera: sceneRenderCamera,
      translateScenePointInto: translateScenePointInto,
      createSceneThickLineScratch: createSceneThickLineScratch,
      expandSceneThickLineIntoScratch: expandSceneThickLineIntoScratch,
      sceneBundleNeedsThickLines: sceneBundleNeedsThickLines,
      // 16-scene-webgl.js — file-scope light/exposure helpers.
      // (The per-frame functions like buildPBRDrawList, drawPBRObjectList,
      // and render live inside createScenePBRRenderer closures and are not
      // exposed here. Measure those via a real Scene3D mount in a follow-up
      // if/when we need end-to-end per-frame numbers.)
      scenePBRLightsHash: scenePBRLightsHash,
      hashLightContent: hashLightContent,
      hashEnvironmentContent: hashEnvironmentContent,
      scenePBRUploadLights: scenePBRUploadLights,
      scenePBRUploadExposure: scenePBRUploadExposure,
    };
  }

  // Start when DOM is ready.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapPage);
  } else {
    bootstrapPage();
  }
})();
