  // --------------------------------------------------------------------------
  // Bootstrap-only initialization
  // --------------------------------------------------------------------------

  function hasAttributeName(el, attr) {
    return Boolean(el && el.hasAttribute && el.hasAttribute(attr));
  }

  function sceneNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function disposeBootstrapOnlyPage() {
    gosxHost.dom.dispose(document.body || document.documentElement);
  }

  function bootstrapLitePage() {
    refreshGosxEnvironmentState("bootstrap-lite");
    refreshGosxDocumentState("bootstrap-lite");
    // dom.ts is included before this entry point in the lite bundle.
    gosxHost.dom.mount(document.body || document.documentElement);
    window.__gosx.ready = true;
    refreshGosxDocumentState("ready");
  }

  let liteRuntimeDOM = null;

  function activateLiteBootstrap() {
    window.__gosx.partialBootstrap = "lite";
    if (liteRuntimeDOM) {
      gosxHostCompatibility.install("__gosx_runtime_dom", liteRuntimeDOM);
      installGosxEnvironmentObservers();
      installGosxDocumentObservers();
    }
    gosxHost.lifecycle = Object.assign(gosxHost.lifecycle || {}, {
      bootstrapPage: bootstrapLitePage,
      disposePage: disposeBootstrapOnlyPage,
    });
    gosxHostCompatibility.install("__gosx_bootstrap_page", bootstrapLitePage);
    gosxHostCompatibility.install("__gosx_dispose_page", disposeBootstrapOnlyPage);
  }

  // A later page needs a fuller bootstrap. Release the listeners it installs
  // again, and the DOM guard so that it installs its own mount and dispose. The
  // other shared modules install once per document and stay.
  function retireLiteBootstrap() {
    disposeGosxStateObservers();
    window.__gosx.motion.disposeAll();
    liteRuntimeDOM = gosxHostCompatibility.read("__gosx_runtime_dom");
    gosxHostCompatibility.clear("__gosx_runtime_dom");
    window.__gosx.partialBootstrap = undefined;
  }

  (window.__gosx.partialBootstraps || (window.__gosx.partialBootstraps = {})).lite = {
    activate: activateLiteBootstrap,
    retire: retireLiteBootstrap,
  };
  activateLiteBootstrap();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapLitePage);
  } else {
    bootstrapLitePage();
  }
})();
