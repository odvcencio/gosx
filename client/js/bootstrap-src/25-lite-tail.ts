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

  gosxHost.lifecycle = Object.assign(gosxHost.lifecycle || {}, {
    bootstrapPage: bootstrapLitePage,
    disposePage: disposeBootstrapOnlyPage,
  });
  gosxHostCompatibility.install("__gosx_bootstrap_page", bootstrapLitePage);
  gosxHostCompatibility.install("__gosx_dispose_page", disposeBootstrapOnlyPage);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapLitePage);
  } else {
    bootstrapLitePage();
  }
})();
