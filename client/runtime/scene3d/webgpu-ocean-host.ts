// The open ocean and its reflections ship in
// bootstrap-feature-scene3d-webgpu-ocean.js. The mount fetches that file with
// the renderer for a scene that declares an ocean; a scene that gains one later
// keeps its last frame until the file lands (wgpuOceanReady).
let wgpuOceanParts: any = null;

// wgpuOceanLoaded returns the ocean's functions, or null before the file.
function wgpuOceanLoaded(): any {
  const api = window.__gosx_scene3d_webgpu_ocean_api;
  if (!wgpuOceanParts && api) {
    wgpuOceanParts = api.create({ WGSL_ENCODE_SRGB, WGSL_POST_VERTEX, _fT, _uB, sceneOceanCloudWGSL, wgpuBGL, wgpuCachedBindGroup,
      wgpuCreateValidatedPipeline, wgpuLoadTexture, wgpuOceanEnsure, wgpuRequirePipeline });
  }
  return wgpuOceanParts;
}

// wgpuOceanReady reports whether this frame can be drawn. After a failed fetch
// it can: the scene keeps drawing without its ocean.
function wgpuOceanReady(s: any, env: any): boolean {
  if (!env?.ocean || wgpuOceanLoaded() || s.oceanResources.unavailable) return true;
  sceneWebGPURequestLeaf(s, "webgpu-ocean", () => { s.oceanResources.unavailable = true; });
  return false;
}

function wgpuOceanFrame(resources: any, pass: any, opts: any): boolean {
  const ocean = wgpuOceanLoaded();
  if (ocean) return ocean.draw(resources, pass, opts);
  opts.publishAttribute("data-gosx-scene3d-ocean", "unavailable");
  return true;
}
