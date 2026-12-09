(function () {
  const script = document.currentScript;
  if (!(script instanceof HTMLScriptElement)) return;

  const gpu = "gpu" in navigator ? navigator.gpu : null;
  const hasWebGPU = !!gpu && typeof gpu === "object" && "requestAdapter" in gpu && typeof gpu.requestAdapter === "function";
  const href = hasWebGPU ? script.dataset.gosxScene3dWebgpuUrl : script.dataset.gosxScene3dWebglUrl;
  if (!href) return;

  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "script";
  link.crossOrigin = "anonymous";
  link.referrerPolicy = "no-referrer";
  link.href = href;
  if (script.nonce) link.nonce = script.nonce;
  document.head.append(link);
})();
