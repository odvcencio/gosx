// @ts-check
// Registers the vendored OpenGame SDK (client/js/vendor/opengame-sdk.ts) as a
// feature once its script has run, so the loader finds a factory and logs no
// error. The SDK installs window.OpenGame itself.
(function() {
  "use strict";
  const register = window.__gosx_register_bootstrap_feature;
  if (typeof register === "function") register("opengame-sdk", function() { return {}; });
})();
