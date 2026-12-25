
  return { name: "textlayout" };
  }

  // Text that arrives after the page started, such as the first label of a
  // scene, loads this chunk without asking for the feature by name. So the
  // engine starts here, once, and the factory hands out what it returned.
  // bootstrap-lite.js has no feature host, and bootstrap.js its own engine.
  let feature = null;
  const start = () => feature ||= runTextLayoutEngine();
  window.__gosx_register_bootstrap_feature?.("textlayout", start);
  if (!window.__gosx_text_layout_engine_ready?.()) start();
})();
