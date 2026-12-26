
    // Canvas boards and engine surfaces have a file of their own, because most
    // pages with engines have neither. Only the page waits for it, not its engines.
    async function mountSurfaces(manifest) {
      const name = "engine-surfaces", page = goWASMEnginePageGeneration; // disposePage counts it up.
      if (manifest?.features?.includes(name) || !document.querySelector("[data-gosx-surface-kind],[data-gosx-engine-bytecode]")) return;
      try {
        const feature = await ensureBootstrapFeature(name);
        if (page === goWASMEnginePageGeneration) await feature?.runtimeReady();
      } catch (error) {
        console.error("[gosx] feature " + name + " unavailable:", error);
        reportEngineIssue(() => ({type: "feature", ref: name, message: "canvas boards and engine surfaces unavailable", error}));
      }
    }

    return {
      runtimeReady(manifest, reuseEngineIDs, isNavigationBootstrap) {
        return Promise.all([mountAllEngines(manifest, reuseEngineIDs, isNavigationBootstrap), mountSurfaces(manifest)]);
      },
      disposePage(reuseEngineIDs) {
        const reuseIDs = reuseEngineIDs instanceof Set ? reuseEngineIDs : new Set();
        window.__gosx.deferredEngines?.clear();
        lastMountManifest = null;
        goWASMEnginePageGeneration += 1;
        for (const pending of Array.from(pendingEngineRuntimes.values())) {
          disposePendingEngine(pending, true);
        }
        for (const engineID of Array.from(window.__gosx.engines.keys())) {
          if (reuseIDs.has(engineID)) {
            const record = window.__gosx.engines.get(engineID);
            if (record && record.mount && typeof record.mount.setAttribute === "function") {
              record.mount.setAttribute("data-gosx-engine-reused", "true");
            }
            if (typeof window !== "undefined" && typeof window.__gosx_emit === "function") {
              window.__gosx_emit("info", "engine", "engine-reused-across-navigation", {
                engineID: String(engineID || ""),
                component: String((record && record.component) || ""),
              });
            }
            continue;
          }
          gosxHost.engines.dispose(engineID);
        }
      },
      disposeEngine: gosxHost.engines.dispose,
      engineFrame: gosxHost.engines.frame,
    };
  });
})();
