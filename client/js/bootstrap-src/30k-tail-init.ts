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

  // The features whose code is in this file or that it can load.
  const includedFeatures = ["arcade-audio", "browser-services", "controllers", "deferred-engines", "engine-worker", "engines", "hubs", "islands", "textlayout", "video"];
  // Where the chunks of other features leave what they bring. A script tag
  // after bootstrap.js is enough for these. The chunks that aren't named here
  // do nothing without a loader, and this file has none for them.
  const featureAPIs = {
    "audio-worklet": "goSXAudioWorklet",
    "motion-scene": "__gosx.motion.prepareSceneTransition",
    "motion-svg": "__gosx.motion.createSVGMorph",
    "motion-track": "__gosx.motion.createTrackSampler",
    "motion-transport": "__gosx.motion.createTransport",
    netplay: "__gosx.netplay",
    opengame: "__gosx.opengame",
    "opengame-sdk": "OpenGame.bridge",
    "scene3d-animation-graph": "__gosx_scene3d_animation_graph_api",
  };
  let missingFeaturesReported = false;

  // reportMissingFeatures says once per page what the page asks for and this
  // file doesn't have. Without it those parts of the page just stay empty.
  function reportMissingFeatures(manifest) {
    // The page's other scripts have to run first.
    if (document.readyState !== "complete") {
      const page = goWASMEnginePageGeneration; // disposePage counts it up.
      return window.addEventListener("load", () => { if (page === goWASMEnginePageGeneration) reportMissingFeatures(manifest); }, { once: true });
    }
    const has = path => path?.split(".").reduce((value, key) => value?.[key], window) != null;
    const missing = (manifest?.features || []).filter(name => !includedFeatures.includes(name) && !has(featureAPIs[name]));
    // In a frame the OpenGame adapter waits for its SDK.
    if (manifest?.features?.includes("opengame") && has(featureAPIs.opengame) && window.parent !== window && !has(featureAPIs["opengame-sdk"])) missing.push("opengame-sdk");
    // Engines that ask for a worker run on the main thread here, and these must not.
    if (manifest?.engines?.some(entry => entry?.workerMode === "required")) missing.push("engine-worker");
    if (document.querySelector("[data-gosx-surface-kind]:not([data-gosx-engine-bytecode])")) missing.push("gosx.CanvasBoard");
    // The loader of surface.HeadAssets() mounts the surfaces of a page load only.
    if (document.querySelector("[data-gosx-engine-bytecode]") && (pendingIsNavigationBootstrap || !window.__gosx_surface_discover)) missing.push("engine surfaces");
    if (missingFeaturesReported || !missing.length) return;
    missingFeaturesReported = true;
    const message = "bootstrap.js does not include " + missing.join(", ") + ". See docs/immutable-asset-caching.md for what to use instead.";
    console.error("[gosx] " + message);
    window.__gosx?.reportIssue?.({ scope: "bootstrap", type: "feature", ref: missing.join(","), source: "bootstrap.js", message });
  }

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
    missingFeaturesReported = false;
    reportMissingFeatures(manifest);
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
      gosxRuntimeReady(true);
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

  // The load that startKernelRuntime started last, its download, and whether it
  // still runs.
  let kernelRuntime = null;
  let kernelDownload;
  let kernelRuntimeStarts = false;

  // A "kernel" engine runs no program, but it can call helpers of the Go
  // runtime. Scene3D does for materials that move. It works without them as
  // well, and picks them up when they come. So the page doesn't wait.
  function startKernelRuntime(manifest) {
    // One that still runs from the page before serves this page as well.
    if (kernelRuntimeStarts || runtimeReady() || !manifest.runtime?.path || !manifest.engines?.some(entry => entry?.runtime === "kernel")) return;
    // The loader of engine surfaces starts a runtime of its own on a page load, with these helpers.
    if (!pendingIsNavigationBootstrap && document.querySelector("[data-gosx-engine-bytecode]") && hasScript("/surface/runtime.js")) return;
    kernelRuntimeStarts = true;
    kernelDownload = Object.assign(new AbortController(), { parts: 0 });
    kernelRuntime = gosxRuntime.loader.load(manifest.runtime, manifest, kernelDownload)
      .catch(() => {}) // The loader reports the error.
      .then(() => { kernelRuntimeStarts = false; });
  }

  // Whether the page has the runtime that a manifest needs. The loader has one
  // load at a time, so a kernel runtime that is on its way comes first. It may
  // lack features that this manifest needs, such as those for hubs. A download
  // that brings nothing for 20 seconds may never end: the page stops it and loads
  // the runtime itself. A slow one goes on, because a new one would start over.
  async function hasRuntimeFor(manifest) {
    const kernel = kernelRuntime, download = kernelDownload;
    let parts = download?.parts;
    const check = kernel && setInterval(() => { if (parts === (parts = download.parts)) download.abort(); }, 20000);
    await kernel;
    clearInterval(check);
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
    reportMissingFeatures(delta);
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
