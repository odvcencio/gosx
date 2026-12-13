// @ts-check
// GoSX browser host: page disposal and engine reuse.
// 30g — page disposal and persistent scene engines across soft navigations.
//
// Chunks: bootstrap.js only. Soft navigation calls disposePage, which keeps
// the scene engines the reuse rule allows and disposes the rest.
// Calls into 30d, 30e and 30f.
  async function disposePage(reuseEngineIDs: any, nextDoc: any) {
    const host: any = gosxHost;
    const pageHost: any = (window as any).__gosx;
    const reuseIDs = reuseEngineIDs instanceof Set ? reuseEngineIDs : new Set();
    pageHost.deferredEngines?.clear();
    if (typeof lastMountManifest !== "undefined") lastMountManifest = null;
    goWASMEnginePageGeneration += 1;
    for (const pending of Array.from(pendingEngineRuntimes.values())) {
      disposePendingEngine(pending, true);
    }
    for (const islandID of Array.from(pageHost.islands.keys())) {
      host.islands.dispose(islandID);
    }
    if (pageHost.computeIslands) {
      for (const islandID of Array.from(pageHost.computeIslands.keys())) {
        host.islands.disposeCompute(islandID);
      }
    }
    for (const engineID of Array.from(pageHost.engines.keys())) {
      if (reuseIDs.has(engineID)) {
        const record = pageHost.engines.get(engineID);
        reportEngineReuseTelemetry(engineID, record && record.component, record && record.mount);
        continue; // carried across the navigation — see window.__gosx_reusable_engines
      }
      host.engines.dispose(engineID);
    }
    host.hubs.preparePage(nextDoc);
    if (pageHost.controllers) {
      for (const controllerID of Array.from(pageHost.controllers.keys())) {
        host.controllers.dispose(controllerID);
      }
    }
    pageHost.controllers = new Map();
    disposeManagedMotion();
    disposeManagedTextLayouts();
    pendingManifest = null;
    pageHost.ready = false;
  }

  // --------------------------------------------------------------------------
  // Persistent scene engines across soft navigations
  // --------------------------------------------------------------------------
  //
  // Soft navigation (server/navigation_runtime.js) used to dispose EVERY
  // mounted engine on every navigate() and let bootstrapPage() re-mount from
  // the incoming manifest — so a page-spanning background (e.g. a Scene3D
  // starfield) tore down and rebuilt its WebGL/WebGPU context on every nav,
  // producing a visible re-mount blink even though the scene never actually
  // changed. window.__gosx_reusable_engines lets the navigation runtime
  // identify engines it can carry across a navigation instead: disposePage
  // (above) skips disposing them, replaceBody moves the LIVE mount element
  // into the new body instead of cloning a fresh one (a same-document move
  // preserves the canvas's rendering context; removal+recreation does not),
  // and mountAllEngines skips remounting them.
  //
  // Reuse rule (deliberately conservative — false positives would visibly
  // break the page): same id/component/mountId and either byte-identical props,
  // or a GoSXScene3D props.scene change fully expressible by scene.DiffScene's
  // existing command protocol. Commands are applied before DOM reconciliation.
  // Any outer-prop/remount-field change or command error falls back to the
  // original dispose+remount behavior. Runtime-only camera/simulation/quality
  // state survives only on a successful reuse.
  function engineMountConfigIdentical(outgoingEntry: { id?: string; component?: string; mountId?: string; props?: unknown; litSurface?: unknown; pixelSurface?: unknown }, incomingEntry: { id?: string; component?: string; mountId?: string; props?: unknown; litSurface?: unknown; pixelSurface?: unknown }) {
    try {
      return JSON.stringify(outgoingEntry.litSurface || null) === JSON.stringify(incomingEntry.litSurface || null)
        && JSON.stringify(outgoingEntry.pixelSurface || null) === JSON.stringify(incomingEntry.pixelSurface || null);
    } catch (_e) {
      return false;
    }
  }

  function scenePayloadIdentical(outgoingEntry: any, incomingEntry: any) {
    try {
      return JSON.stringify(outgoingEntry.props || null) === JSON.stringify(incomingEntry.props || null);
    } catch (_e) {
      return false;
    }
  }

  async function reusableEngines(nextDoc: any) {
    const reusable = new Set<string>();
    if (!nextDoc || !pendingManifest || !Array.isArray(pendingManifest.engines)) {
      return reusable;
    }
    let nextManifest: any = null;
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
    const nextByID = new Map<string, any>();
    for (const entry of nextManifest.engines) {
      if (entry && entry.id) nextByID.set(String(entry.id), entry);
    }
    for (const outgoingEntry of pendingManifest.engines) {
      if (!outgoingEntry || !outgoingEntry.id) continue;
      const engineID = String(outgoingEntry.id);
      const record = (window as any).__gosx.engines.get(engineID);
      if (!record || record.disposed) continue; // nothing live to carry over
      const incomingEntry = nextByID.get(engineID);
      if (!incomingEntry) continue;
      if (String(outgoingEntry.component || "") !== String(incomingEntry.component || "")) continue;
      if (String(outgoingEntry.mountId || outgoingEntry.id || "") !== String(incomingEntry.mountId || incomingEntry.id || "")) continue;
      if (String(outgoingEntry.component || "") === "GoSXScene3D") {
        if (!await runtimeSceneNavigationTryReuse(record, outgoingEntry.props || null, incomingEntry.props || null)) continue;
      } else if (!scenePayloadIdentical(outgoingEntry, incomingEntry)
        || !engineMountConfigIdentical(outgoingEntry, incomingEntry)) {
        continue;
      }
      reusable.add(engineID);
    }
    return reusable;
  }

  (gosxHost as any).lifecycle = Object.assign((gosxHost as any).lifecycle || {}, {
    disposePage,
    reusableEngines,
  });
  (gosxHostCompatibility as any).install("__gosx_dispose_page", disposePage);
  (gosxHostCompatibility as any).install("__gosx_reusable_engines", reusableEngines);

  function reportEngineReuseTelemetry(engineID: any, component: any, mount: any) {
    if (mount && typeof mount.setAttribute === "function") {
      mount.setAttribute("data-gosx-engine-reused", "true");
    }
    const emitFn: any = typeof window !== "undefined" ? (window as any).__gosx_emit : undefined;
    if (typeof emitFn === "function") {
      emitFn("info", "engine", "engine-reused-across-navigation", {
        engineID: String(engineID || ""),
        component: String(component || ""),
      });
    }
  }
