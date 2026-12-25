// 30j — the runtime ready callback the Go WASM binary calls once the runtime
// finishes initialization.
//
// Chunks: bootstrap.js only. Drives 30i hydration and 30b engine mounting.
  // --------------------------------------------------------------------------
  // Runtime ready callback
  // --------------------------------------------------------------------------

  // Called by the Go WASM binary once the runtime has finished initializing
  // and all exported functions (__gosx_hydrate, __gosx_action, etc.) are
  // registered. This is the signal that it is safe to hydrate islands. A page
  // that needs no runtime calls it itself, with true.
  window.__gosx_runtime_ready = function(mountPage) {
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
    if (!pendingManifest) {
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
      return;
    }

    // The runtime of startKernelRuntime mounts nothing. The page is up already, or goes on by itself.
    if (kernelRuntimeStarts && !mountPage) return;
    if (!mountPage) kernelRuntime = null; // From here on the runtime is the page's own.

    mountAllEngines(pendingManifest, pendingEngineReuseIDs, pendingIsNavigationBootstrap).then(function() {
      return Promise.all([
        gosxHost.hydration.hydrateAll(pendingManifest),
        gosxHost.hubs.connectAll(pendingManifest),
        gosxHost.controllers.mountAll(pendingManifest),
      ]);
    }).then(function() {
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
      document.dispatchEvent(new CustomEvent("gosx:ready"));
    }).catch(function(e) {
      console.error("[gosx] bootstrap failed:", e);
      window.__gosx.ready = true;
      refreshGosxDocumentState("ready");
    });
  };
  // As it is installed, because gosx perf wraps it. bootstrapPage calls this one:
  // while a Go runtime starts, the loader has a function of its own on window.
  const gosxRuntimeReady = window.__gosx_runtime_ready;
