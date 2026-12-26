  // --------------------------------------------------------------------------
  // Selective runtime bootstrap
  // --------------------------------------------------------------------------

  const bootstrapFeatureFactories = window.__gosx_bootstrap_features || Object.create(null);
  const activeBootstrapFeatures = new Map();
  const loadedSceneHydrateURLs = new Set();
  const pendingSceneHydrateURLs = new Map();
  // Capture the live document authorization before any soft navigation.
  const deferredSceneDocumentNonce = gosxCurrentScriptNonce();
  // In-flight feature loads, keyed by name. Two callers can ask for the same
  // feature in the same tick — the document gate and the manifest gate both ask
  // for "textlayout" — and a feature factory must run exactly once.
  const pendingBootstrapFeatures = new Map();
  let pendingFeatureLoad = Promise.resolve([]);
  let startedFeatureLoad, startedRuntime;
  let pageGeneration = 0; // disposePage counts it up.

  window.__gosx_bootstrap_features = bootstrapFeatureFactories;
  window.__gosx_register_bootstrap_feature = function(name, factory) {
    const featureName = String(name || "").trim();
    if (!featureName || typeof factory !== "function") {
      console.error("[gosx] invalid feature");
      return;
    }
    bootstrapFeatureFactories[featureName] = factory;
  };

  function hasAttributeName(el, attr) {
    return Boolean(el && el.hasAttribute && el.hasAttribute(attr));
  }

  function bootstrapFeatureAPI() {
    return {
      ensureBootstrapFeature,
      registerCapabilityProbe,
      engineFactories,
      fetchProgram,
      inferProgramFormat,
      loadScriptTag,
      gosxBasePathURL,
      engineFrame,
      cancelEngineFrame,
      capabilityList,
      requiredCapabilityList,
      runtimeCapabilityStatus,
      engineCapabilityStatus,
      browserCapabilitySupported,
      applyRuntimeCapabilityState,
      activateInputProviders,
      releaseInputProviders,
      clearChildren,
      sceneNumber,
      sceneBool,
      gosxReadSharedSignal,
      gosxNotifySharedSignal,
      gosxSubscribeSharedSignal,
      setSharedSignalJSON,
      setSharedSignalValue,
    };
  }

  function runtimeFeatureAssets() {
    if (window.__gosx && window.__gosx.document && typeof window.__gosx.document.get === "function") {
      const state = window.__gosx.document.get();
      if (state && state.assets && state.assets.runtime) {
        return state.assets.runtime;
      }
    }
    return {};
  }

  function runtimeFeaturePreloadPath(fileName) {
    const head = document && document.head;
    const nodes = head && head.children ? Array.from(head.children) : [];
    for (const node of nodes) {
      if (!node || String(node.tagName || "").toUpperCase() !== "LINK") {
        continue;
      }
      const rel = String((node.getAttribute && node.getAttribute("rel")) || node.rel || "").toLowerCase();
      const as = String((node.getAttribute && node.getAttribute("as")) || node.as || "").toLowerCase();
      const href = String((node.getAttribute && node.getAttribute("href")) || node.href || "");
      if (rel === "preload" && as === "script" && href.includes(fileName + ".")) {
        return href;
      }
    }
    return "";
  }

  function bootstrapFeatureKey(name) {
    return "bootstrapFeature" + name.replace(/(?:^|-)(\w)/g, function(_m, ch) { return ch.toUpperCase(); }) + "Path";
  }

  function bootstrapFeatureURL(name) {
    const assets = runtimeFeatureAssets();
    // textlayout predates the derived-key rule; its contract key keeps a capital L.
    const publicPath = assets[bootstrapFeatureKey(name)]
      || (name === "textlayout" ? assets.bootstrapFeatureTextLayoutPath : "")
      || runtimeFeaturePreloadPath("bootstrap-feature-" + name);
    return publicPath ? String(publicPath).trim() : gosxBasePathURL("/gosx/bootstrap-feature-" + name + ".js");
  }

  function ensureBootstrapFeature(name, skipTextLayout) {
    if (name === "scene3d") {
      syncDeferredSceneScriptConfig();
      if (!skipTextLayout && document.getElementById("gosx-deferred-scene3d") && manifestNeedsTextLayoutFeature(["scene3d"])) {
        return ensureBootstrapFeature("textlayout").then(function() { return ensureBootstrapFeature("scene3d", true); });
      }
    }
    if (activeBootstrapFeatures.has(name)) {
      return Promise.resolve(activeBootstrapFeatures.get(name));
    }
    if (pendingBootstrapFeatures.has(name)) {
      const pending = pendingBootstrapFeatures.get(name);
      return name === "scene3d" ? pending.then(function(feature) { syncDeferredSceneScriptConfig(); return feature; }) : pending;
    }
    const pending = initBootstrapFeature(name).then(function(feature) {
      pendingBootstrapFeatures.delete(name);
      if (name === "scene3d") syncDeferredSceneScriptConfig();
      return feature;
    }, function(error) {
      pendingBootstrapFeatures.delete(name);
      throw error;
    });
    pendingBootstrapFeatures.set(name, pending);
    return pending;
  }

  async function initBootstrapFeature(name) {
    if (activeBootstrapFeatures.has(name)) {
      return activeBootstrapFeatures.get(name);
    }

    // The monolithic bootstrap.js carries the text-layout engine inline, so the
    // forwarders in 00-textlayout.js already reach a registered engine. Skip
    // the fetch in that case.
    if (name === "textlayout"
      && typeof window.__gosx_text_layout_engine_ready === "function"
      && window.__gosx_text_layout_engine_ready()) {
      const inlineFeature = { name: "textlayout" };
      activeBootstrapFeatures.set(name, inlineFeature);
      return inlineFeature;
    }

    // Scene3D is loaded via a deferred <script> tag emitted by the Go renderer,
    // not dynamically by the runtime. Wait for it to signal readiness.
    if (name === "scene3d") {
      if (!window.__gosx_scene3d_available) {
        const template = document.getElementById("gosx-deferred-scene3d");
        if (template && template.content) {
          const hydrate = template.content.querySelector('script[data-gosx-script="feature-scene3d-hydrate"]');
          if (hydrate) {
            const hydrateKey = deferredSceneScriptKey(hydrate);
            if (!loadedSceneHydrateURLs.has(hydrateKey)) await appendDeferredSceneScript(hydrate);
          }
          const source = template.content.querySelector('script[data-gosx-script="feature-scene3d"]');
          if (!source) throw new Error("deferred Scene3D script is missing");
          let script = document.querySelector('script[data-gosx-script="feature-scene3d"]');
          if (!script) {
            script = cloneDeferredSceneScript(source);
            document.head.appendChild(script);
          }
          try { await waitForScene3DChunk(); } catch (error) {
            // A timeout does not cancel a script download; keep that element
            // so retries cannot cause a second copy to execute later.
            if (String(error?.message || error).includes("chunk failed to load")) script.remove();
            throw error;
          }
        } else {
          await waitForScene3DChunk();
        }
      }
      var scene3dFeature = { name: "scene3d" };
      activeBootstrapFeatures.set(name, scene3dFeature);
      return scene3dFeature;
    }

    let factory = bootstrapFeatureFactories[name];
    if (!factory) {
      const jsRef = bootstrapFeatureURL(name);
      if (!jsRef) {
        return null;
      }
      const video = name === "video";
      await loadScriptTag(jsRef, "feature-" + name, video ? () => bootstrapFeatureFactories.video : null,
        video ? runtimeFeatureAssets().bootstrapFeatureVideoIntegrity : "");
      factory = bootstrapFeatureFactories[name];
    }

    if (typeof factory !== "function") {
      console.error("[gosx] missing bootstrap feature:", name);
      return null;
    }

    try {
      const feature = factory(bootstrapFeatureAPI()) || {};
      activeBootstrapFeatures.set(name, feature);
      return feature;
    } catch (error) {
      console.error("[gosx] feature init " + name + ":", error);
      return null;
    }
  }

  // After a soft navigation the existing scene script remains live while the
  // destination advertises its optional chunk URLs on an inert template.
  function syncDeferredSceneScriptConfig() {
    const source = document.getElementById("gosx-deferred-scene3d")?.content?.querySelector('script[data-gosx-script="feature-scene3d"]');
    const live = document.querySelector('script[data-gosx-script="feature-scene3d"]');
    if (!source || !live) return;
    for (const attr of Array.from(live.attributes)) {
      if (attr.name.startsWith("data-gosx-scene3d-")) live.removeAttribute(attr.name);
    }
    for (const attr of Array.from(source.attributes)) {
      if (attr.name.startsWith("data-gosx-scene3d-")) live.setAttribute(attr.name, attr.value);
    }
  }

  // Clone the server-authored script attributes, including nonce, integrity and
  // versioned backend URLs. Scripts inside the template remain inert until open.
  function cloneDeferredSceneScript(source) {
    const script = window.__gosx.host.scripts.create({ policy: false });
    for (const attr of Array.from(source.attributes)) script.setAttribute(attr.name, attr.value);
    // A fetched page nonce cannot authorize scripts in the current document.
    script.nonce = "";
    script.removeAttribute("nonce");
    if (deferredSceneDocumentNonce) script.nonce = deferredSceneDocumentNonce;
    return script;
  }
  function deferredSceneScriptKey(source) {
    const src = source.getAttribute("src") || "";
    return new URL(src, document.baseURI).href + "\n" + (source.getAttribute("integrity") || "");
  }
  function appendDeferredSceneScript(source) {
    const url = deferredSceneScriptKey(source);
    let pending = pendingSceneHydrateURLs.get(url);
    if (!pending) {
      const script = cloneDeferredSceneScript(source);
      pending = new Promise(function(resolve, reject) {
        script.onload = function() { loadedSceneHydrateURLs.add(url); pendingSceneHydrateURLs.delete(url); resolve(); };
        script.onerror = function() { pendingSceneHydrateURLs.delete(url); script.remove(); reject(new Error("deferred Scene3D hydrate failed")); };
        document.head.appendChild(script);
      });
      pendingSceneHydrateURLs.set(url, pending);
    }
    const timeoutMS = Number(window.__gosx_runtime_ready_timeout_ms) > 0 ? Number(window.__gosx_runtime_ready_timeout_ms) : 10000;
    // Removing an in-flight script does not reliably prevent execution. Keep
    // one underlying request and let subsequent attempts share its result.
    return new Promise(function(resolve, reject) {
      const timer = setTimeout(function() { reject(new Error("deferred Scene3D hydrate timed out")); }, timeoutMS);
      pending.then(function() { clearTimeout(timer); resolve(); }, function(error) { clearTimeout(timer); reject(error); });
    });
  }

  // waitForScene3DChunk resolves when the Scene3D chunk signals readiness. It
  // rejects when the chunk's script fails to load (a 404 or an integrity
  // failure), when the script runs without signalling (it threw early), or
  // when no signal arrives within __gosx_runtime_ready_timeout_ms (default
  // 10 s). ensureManifestFeatures reports the rejection and drops only Scene3D:
  // the other features still mount, gosx:ready still fires, and each Scene3D
  // mount keeps its server fallback. A chunk that lands after the timeout
  // clears the report and mounts its scenes through the late-factory hook.
  function waitForScene3DChunk() {
    return new Promise(function(resolve, reject) {
      const script = document.querySelector?.('script[data-gosx-script="feature-scene3d"]');
      const src = script?.getAttribute("src") || "";
      const timeoutMS = Number(window.__gosx_runtime_ready_timeout_ms) > 0 ? Number(window.__gosx_runtime_ready_timeout_ms) : 10000;
      let settled = false;
      const settle = function(message) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (message) reject(new Error(message + (src ? " (" + src + ")" : ""))); else resolve();
      };
      const timer = setTimeout(function() { settle("did not signal readiness within " + timeoutMS + " ms"); }, timeoutMS);
      const prev = window.__gosx_scene3d_loaded;
      window.__gosx_scene3d_loaded = function() {
        if (typeof prev === "function") prev();
        if (!settled) return settle("");
        window.__gosx?.clearIssues?.(function(issue) { return issue.ref === "scene3d" || issue.ref === "GoSXScene3D"; });
        window.__gosx_mount_late_engine_factory?.("GoSXScene3D");
      };
      script?.addEventListener?.("error", function() { settle("Scene3D chunk failed to load"); });
      script?.addEventListener?.("load", function() { if (!window.__gosx_scene3d_available) settle("ran but did not signal readiness"); });
    });
  }

  // documentNeedsTextLayoutFeature gates the text-layout engine fetch. The
  // engine is 42.7 KB of minified browser typography — Intl.Segmenter wrappers,
  // CJK line-break tables, hyphenation, vertical writing mode — and it used to
  // ship in every bundle. One querySelector answers for managed text blocks.
  function documentNeedsTextLayoutFeature() {
    if (typeof window.__gosx_document_has_text_layout !== "function") {
      return false;
    }
    return window.__gosx_document_has_text_layout(document);
  }

  // manifestNeedsTextLayoutFeature answers for Scene3D. A Scene3D Label lays out
  // through layoutBrowserText, so a scene that ships a label needs the engine
  // before its first frame. A scene with no label — a galaxy, a particle field,
  // a CSS-driven scene — must not pay 42.7 KB for typography it never calls.
  //
  // The test scans the raw manifest text rather than walking the parsed props.
  // Scene props reach megabytes on compressed geometry, and a substring test on
  // a string the page already holds allocates nothing. A false positive costs
  // one extra fetch, never a wrong frame.
  //
  // A label that arrives after mount, through applyCommands, does not appear in
  // this text. The forwarders in 00-textlayout.js cover that case: the first
  // layout call starts the fetch, and the invalidation listener in
  // 20-scene-mount.js lays the label out again once the engine registers.
  function manifestNeedsTextLayoutFeature(featureNames) {
    if (featureNames.indexOf("scene3d") < 0) {
      return false;
    }
    const node = typeof document.getElementById === "function" ? document.getElementById("gosx-manifest") : null;
    // The label flag is captured at parse time in loadManifest, because a page
    // that opted into data-gosx-release no longer has the JSON text in the DOM
    // by the time this runs.
    const memo = window.__gosx_manifest;
    if (node && memo && memo.element === node) {
      return memo.textHasLabel === true;
    }
    return gosxManifestTextHasSceneLabel(node ? String(node.textContent || "") : "");
  }

  function manifestFeatureNames(manifest) {
    const names = [];
    if (manifest?.engines?.length) {
      names.push("engines");
      if (manifest.engines.some(entry => entry?.deferUntilOpen || entry?.deferUntil === "visible")) names.push("deferred-engines");
      if (manifest.engines.some(entry => entry?.component === "GoSXScene3D" && !entry.deferUntilOpen && entry.deferUntil !== "visible")) names.push("scene3d");
    }
    if (manifest?.hubs?.length) {
      names.push("hubs");
    }
    if (manifest?.controllers?.length) {
      names.push("controllers");
    }
    if (manifestNeedsIslandsFeature(manifest)) {
      names.push("islands");
    }
    for (const name of manifest?.features || []) {
      const key = String(name || "").trim();
      if (key && !names.includes(key)) names.push(key);
    }
    return names;
  }

  function manifestNeedsIslandsFeature(manifest) {
    return Boolean(manifest?.islands?.length || manifest?.computeIslands?.length);
  }

  function manifestNeedsWASMRuntime(manifest) {
    if (gosxRuntime.loader.isAOTOnlyManifest(manifest)) return false;
    return (manifest?.preview && gosxHost.relay?.isPreview?.())
      || manifestNeedsIslandsFeature(manifest)
      || manifest?.engines?.some(entry => entry && (entry.runtime === "shared" || entry.runtime === "kernel"));
  }

  function ensureManifestFeatures(manifest) {
    // A retained scene engine can survive navigation without mounting again.
    // Refresh destination chunk metadata even when no new feature load occurs.
    if (manifest?.engines?.some(entry => entry?.component === "GoSXScene3D" && (entry.deferUntilOpen || entry.deferUntil === "visible"))) syncDeferredSceneScriptConfig();
    const names = manifestFeatureNames(manifest);
    if (manifestNeedsTextLayoutFeature(names)) {
      names.push("textlayout");
    }
    // The engines feature mounts boards and engine surfaces once the page has
    // its runtime, and waits for their file then. This asks for it early.
    if (names.includes("engines") && document.querySelector("[data-gosx-surface-kind],[data-gosx-engine-bytecode]")) {
      ensureBootstrapFeature("engine-surfaces").catch(function() {});
    }
    if (names.length === 0) {
      return Promise.resolve([]);
    }
    return Promise.all(names.map(function(name) {
      // Each feature fails alone: a chunk that is missing or throws is logged
      // with its URL, reported as an issue, and dropped, so the other
      // features still mount.
      return ensureBootstrapFeature(name).catch(function(error) {
        const url = bootstrapFeatureURL(name);
        console.error("[gosx] feature " + name + " unavailable (" + url + "):", error);
        window.__gosx?.reportIssue?.({ type: "feature", ref: name, source: url, message: "feature " + name + " unavailable: " + (error?.message || error), error });
        return null;
      });
    })).then(function(features) {
      return features.filter(Boolean);
    });
  }

  function startFeatures(features, manifest, reuseIDs, isNavigation) {
    return Promise.all(features.map(function(feature) {
      if (!feature || typeof feature.runtimeReady !== "function") {
        return null;
      }
      return feature.runtimeReady(manifest, reuseIDs, isNavigation);
    }));
  }

  async function runRuntimeReadyForPendingManifest() {
    if (typeof window.__gosx_text_layout === "function" && window.__gosx_text_layout !== gosxTextLayout) {
      adoptTextLayoutImpl(window.__gosx_text_layout);
      window.__gosx_text_layout = gosxTextLayout;
    }
    if (typeof window.__gosx_text_layout_metrics === "function" && window.__gosx_text_layout_metrics !== gosxTextLayoutMetrics) {
      adoptTextLayoutMetricsImpl(window.__gosx_text_layout_metrics);
      window.__gosx_text_layout_metrics = gosxTextLayoutMetrics;
    }
    if (typeof window.__gosx_text_layout_ranges === "function" && window.__gosx_text_layout_ranges !== gosxTextLayoutRanges) {
      adoptTextLayoutRangesImpl(window.__gosx_text_layout_ranges);
      window.__gosx_text_layout_ranges = gosxTextLayoutRanges;
    }
    refreshManagedTextLayouts();
    refreshGosxDocumentState("runtime-ready");
    refreshGosxEnvironmentState("runtime-ready");
    // A page starts once. A streamed part can bring the Go runtime to a page that runs
    // without it, and so can the page before, if it was left while the runtime loaded.
    // A page that uses the Go runtime moves to one that takes over, like the one of
    // surface.HeadAssets(), because every call goes there from then on.
    const manifest = pendingManifest, load = pendingFeatureLoad, runtime = window.__gosx_hydrate;
    if (load === startedFeatureLoad && (runtime === startedRuntime || !manifestNeedsWASMRuntime(manifest))) {
      // A manifest doesn't name the boards, and they need the runtime as well.
      return activeBootstrapFeatures.get("engine-surfaces")?.runtimeReady();
    }
    startedFeatureLoad = load;
    startedRuntime = runtime;
    if (!manifest) {
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
      return;
    }

    // Every page has a load of its own, even if it has the manifest of the page
    // before. A page that was left stops here, and the next one starts itself.
    const features = await load;
    if (load !== pendingFeatureLoad) return;
    await startFeatures(features, manifest, pendingEngineReuseIDs, pendingIsNavigationBootstrap);
    if (load !== pendingFeatureLoad) return;
    window.__gosx.ready = true;
    refreshGosxDocumentState("ready");
    document.dispatchEvent(new CustomEvent("gosx:ready"));
  }

  window.__gosx_runtime_ready = function() {
    runRuntimeReadyForPendingManifest().catch(function(error) {
      console.error("[gosx] bootstrap failed:", error);
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
    });
  };

  function normalizeRuntimePayload(entry) {
    const props = entry && entry.props ? entry.props : null;
    const component = String((entry && entry.component) || "");
    const normalizers = window.__gosx_runtime_payload_normalizers;
    const normalize = normalizers && normalizers[component];
    if (typeof normalize !== "function") {
      return props;
    }
    try {
      return normalize(props, entry, { inflateSceneShaderLib: inflateSceneShaderLib }) || null;
    } catch (_e) {
      return null;
    }
  }

  function engineMountConfigIdentical(outgoingEntry, incomingEntry) {
    try {
      return JSON.stringify(outgoingEntry.litSurface || null) === JSON.stringify(incomingEntry.litSurface || null)
        && JSON.stringify(outgoingEntry.pixelSurface || null) === JSON.stringify(incomingEntry.pixelSurface || null);
    } catch (_e) {
      return false;
    }
  }

  function runtimePayloadIdentical(outgoingEntry, incomingEntry) {
    try {
      return JSON.stringify(normalizeRuntimePayload(outgoingEntry)) === JSON.stringify(normalizeRuntimePayload(incomingEntry));
    } catch (_e) {
      return false;
    }
  }

  async function reusableEngines(nextDoc) {
    const reusable = new Set();
    if (!nextDoc || !pendingManifest || !Array.isArray(pendingManifest.engines)) {
      return reusable;
    }
    let nextManifest = null;
    try {
      const el = typeof nextDoc.getElementById === "function" ? nextDoc.getElementById("gosx-manifest") : null;
      if (el) nextManifest = JSON.parse(el.textContent);
    } catch (_e) {
      return reusable;
    }
    if (!nextManifest || !Array.isArray(nextManifest.engines)) {
      return reusable;
    }
    inflateManifestShaderLibs(nextManifest, { publish: false });
    const nextByID = new Map();
    for (const entry of nextManifest.engines) {
      if (entry && entry.id) nextByID.set(String(entry.id), entry);
    }
    for (const outgoingEntry of pendingManifest.engines) {
      if (!outgoingEntry || !outgoingEntry.id) continue;
      const engineID = String(outgoingEntry.id);
      const record = window.__gosx.engines.get(engineID);
      if (!record || record.disposed) continue;
      const incomingEntry = nextByID.get(engineID);
      if (!incomingEntry) continue;
      if (String(outgoingEntry.component || "") !== String(incomingEntry.component || "")) continue;
      if (String(outgoingEntry.mountId || outgoingEntry.id || "") !== String(incomingEntry.mountId || incomingEntry.id || "")) continue;
      if (String(outgoingEntry.component || "") === "GoSXScene3D") {
        if (!await runtimeSceneNavigationTryReuse(
          record,
          normalizeRuntimePayload(outgoingEntry),
          normalizeRuntimePayload(incomingEntry),
        )) continue;
      } else if (!runtimePayloadIdentical(outgoingEntry, incomingEntry)
        || !engineMountConfigIdentical(outgoingEntry, incomingEntry)) {
        continue;
      }
      reusable.add(engineID);
    }
    return reusable;
  }

  async function disposePage(reuseEngineIDs, nextDoc) {
    const reuseIDs = reuseEngineIDs instanceof Set ? reuseEngineIDs : new Set();
    if (gosxHost.dom && typeof gosxHost.dom.dispose === "function") {
      gosxHost.dom.dispose(document.body || document.documentElement);
    } else {
      if (gosxHost.regions && typeof gosxHost.regions.dispose === "function") {
        gosxHost.regions.dispose(document.body || document.documentElement);
      }
      if (gosxHost.surfaces && typeof gosxHost.surfaces.dispose === "function") {
        gosxHost.surfaces.dispose(document.body || document.documentElement);
      }
      disposeManagedMotion();
      disposeManagedTextLayouts();
    }
    for (const feature of Array.from(activeBootstrapFeatures.values())) {
      if (feature && typeof feature.disposePage === "function") {
        feature.disposePage(reuseIDs, nextDoc);
      }
    }
    pageGeneration += 1;
    pendingManifest = null;
    pendingFeatureLoad = Promise.resolve([]);
    pendingEngineReuseIDs = new Set();
    pendingIsNavigationBootstrap = false;
    window.__gosx.ready = false;
  }

  // pendingIsNavigationBootstrap records whether the CURRENT bootstrapPage()
  // call's original argument was a real Set, captured before
  // pendingEngineReuseIDs coerces a missing/non-Set argument away — mirrors
  // client/js/bootstrap-src/30-tail.js. That original distinction is what
  // tells a first page load apart from a soft navigation for
  // mountAllEngines' "engine-remounted" telemetry.
  let pendingEngineReuseIDs = new Set();
  let pendingIsNavigationBootstrap = false;

  async function bootstrapPage(reuseEngineIDs) {
    pendingIsNavigationBootstrap = reuseEngineIDs instanceof Set;
    pendingEngineReuseIDs = pendingIsNavigationBootstrap ? reuseEngineIDs : new Set();
    refreshGosxEnvironmentState("bootstrap-page");
    refreshGosxDocumentState("bootstrap-page");

    // Start the text-layout engine fetch before any mount work. The document
    // scan answers the question now, so the request goes out in parallel with
    // the manifest read and the runtime download. The forwarders in
    // 00-textlayout.js queue mountManagedTextLayouts below and replay it when
    // the engine registers, so the fetch never blocks first paint.
    const textLayoutLoad = documentNeedsTextLayoutFeature()
      ? ensureBootstrapFeature("textlayout")
      : null;

    if (gosxHost.dom && typeof gosxHost.dom.mount === "function") {
      gosxHost.dom.mount(document.body || document.documentElement);
    } else {
      mountManagedMotion(document.body || document.documentElement);
      mountManagedTextLayouts(document.body || document.documentElement);
      if (gosxHost.surfaces && typeof gosxHost.surfaces.mount === "function") {
        gosxHost.surfaces.mount(document.body || document.documentElement);
      }
      if (gosxHost.stream && typeof gosxHost.stream.consume === "function") {
        gosxHost.stream.consume(document.body || document.documentElement);
      }
      if (gosxHost.regions && typeof gosxHost.regions.mount === "function") {
        gosxHost.regions.mount(document.body || document.documentElement);
      }
    }

    const manifest = loadManifest();
    const connectHubs = gosxHost.hubs?.connectAll;
    if (!manifest?.hubs?.length && connectHubs) await connectHubs(manifest);
    if (!manifest) {
      pendingManifest = null;
      // A page can hold text blocks and no manifest. Keep the text-layout load
      // in the pending set so window.__gosx.ready waits for the engine.
      pendingFeatureLoad = textLayoutLoad
        ? textLayoutLoad.then(function(feature) { return feature ? [feature] : []; }, function() { return []; })
        : Promise.resolve([]);
      pendingEngineReuseIDs = new Set();
      pendingIsNavigationBootstrap = false;
      await pendingFeatureLoad;
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
      return;
    }

    inflateManifestShaderLibs(manifest);
    pendingManifest = manifest;
    pendingFeatureLoad = ensureManifestFeatures(manifest);
    window.__gosx.ready = false;

    if (manifestNeedsWASMRuntime(manifest)) {
      if (!manifest.runtime || !manifest.runtime.path) {
        console.error("[gosx] islands, compute islands, and shared runtime engines require manifest.runtime.path");
        window.__gosx_runtime_ready();
        return;
      }
      if (runtimeReady()) {
        window.__gosx_runtime_ready();
        return;
      }
      await Promise.all([
        pendingFeatureLoad,
        loadRuntime(manifest.runtime),
      ]);
      return;
    }

    const load = pendingFeatureLoad;
    await load;
    if (load === pendingFeatureLoad) window.__gosx_runtime_ready();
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
    const page = pageGeneration;
    manifestDeltaTail = manifestDeltaTail.then(() => mountManifestDelta(delta, page)).catch((error) => {
      console.error("[gosx] manifest delta failed:", error);
    });
    return manifestDeltaTail;
  }

  async function mountManifestDelta(delta, page) {
    while (!window.__gosx.ready) await new Promise((resolve) => setTimeout(resolve, 25));
    // A navigation takes the fragment away, so its delta ends as well.
    if (page !== pageGeneration) return;
    inflateManifestShaderLibs(delta);
    const features = ensureManifestFeatures(delta);
    if (manifestNeedsWASMRuntime(delta) && !runtimeReady()) {
      await gosxRuntime.loader.load(delta.runtime, delta);
    }
    const loaded = await features;
    if (page === pageGeneration) await startFeatures(loaded, delta, new Set(), false);
  }

  window.__gosx.applyManifestDelta = applyManifestDelta;
  window.__gosx_manifest_deltas?.forEach(applyManifestDelta);

  gosxHost.lifecycle = Object.assign(gosxHost.lifecycle || {}, { bootstrapPage, disposePage, reusableEngines });
  gosxHostCompatibility.install("__gosx_bootstrap_page", bootstrapPage);
  gosxHostCompatibility.install("__gosx_dispose_page", disposePage);
  gosxHostCompatibility.install("__gosx_reusable_engines", reusableEngines);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapPage);
  } else {
    bootstrapPage();
  }
})();
