// Shader warm-up on a mounted WebGPU scene: every batch compiles, and "ready"
// waits for the compiles to finish.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const H = require("./runtime-test-harness.ts");
const selena = (tag: string) => {
  const code = `@vertex fn vertexMain() -> @builtin(position) vec4f { return vec4f(0.0); }
@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); } // ${tag}`;
  return {
  materialKind: "custom", shaderBackend: "selena", customVertex: "x", customFragment: "x",
  customVertexWGSL: code, customFragmentWGSL: code,
  shaderLayout: { schemaVersion: "selena.descriptor.v1", languageVersion: "selena.lang.v1", material: tag, kind: "mesh", entryPoints: { vertex: "vertexMain", fragment: "fragmentMain" },
    attributes: [{ location: 0, name: "position", type: "vec3" }], textures: [],
    uniformBlock: { size: 64, fields: [{ name: "mvp", type: "mat4", offset: 0, size: 64 }], defaults: [] }, wgsl: { group: 0, binding: 0 }, metal: { buffer: 0 } },
  };
};
async function mounted(count: number, hold: boolean, animate: boolean) {
  const mount = new H.FakeElement("div", null); mount.id = "scene-warm";
  const fake = H.makeFakeGPUDevice({ renderBundles: true }), device = fake.device;
  const requested = new Set<string>(), linked = new Set<string>(), waiting: (() => void)[] = [];
  const create = device.createRenderPipeline.bind(device);
  device.createRenderPipelineAsync = (desc: any): Promise<any> => {
    const code = [desc.vertex, desc.fragment].map((s: any) => s?.module?.desc?.code || s?.module?.code || "").join(" ");
    const tag = /\/\/ (mat-\d+)/.exec(code)?.[1];
    const p = create(desc); if (!tag) return Promise.resolve(p);
    requested.add(tag);
    if (!hold) { linked.add(tag); return Promise.resolve(p); }
    return new Promise((resolve) => waiting.push(() => { linked.add(tag); resolve(p); }));
  };
  const chunks: any = {};
  for (const n of ["engines", "scene3d-webgpu", "scene3d-postfx-webgpu", "scene3d-compute", "scene3d-webgl", "scene3d-postfx-webgl", "scene3d-warmup"]) chunks[`/gosx/bootstrap-feature-${n}.js`] = { text: H.freshFeatureBundleSource(n === "engines" ? n : n) };
  const env = H.createContext({
    elements: [mount], enableWebGPU: true, enableWebGL2: true,
    navigatorGPU: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => device }), getPreferredCanvasFormat: () => "rgba8unorm" },
    createWebGPUContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({ __kind: "canvasTextureView" }) }) }),
    fetchRoutes: chunks,
    manifest: H.scene3dWebGLSplitManifest("scene-warm", { preferWebGPU: true, autoRotate: animate,
      shaderWarmup: { materials: Array.from({ length: count }, (_, i) => ({ material: selena("mat-" + i) })) },
      scene: { backendCaps: { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] }, objects: [{ id: "crate", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false }] } }),
  });
  env.context.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  env.context.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const events: any[] = [];
  mount.addEventListener("gosx:scene3d:shader-progress", (e: any) => events.push({ done: e.detail.done, total: e.detail.total, ready: e.detail.ready, requested: requested.size, linked: linked.size }));
  const raf = H.installManualRAF(env.context);
  H.runScript(H.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  H.runScript(H.bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  if (!env.context.__gosx_scene3d_warmup_api) H.runScript(H.freshFeatureBundleSource("scene3d-warmup"), env.context, "warmup.js");
  await H.flushAsyncWork(); await H.flushSceneInitialFrameBoundary(raf); await H.flushAsyncWork();
  for (let i = 0; i < 24; i++) { raf.flush(16 * (i + 1)); await H.flushAsyncWork(); }
  return { renderer: mount.getAttribute("data-gosx-scene3d-renderer"), shaders: mount.getAttribute("data-gosx-scene3d-shaders"), done: mount.getAttribute("data-gosx-scene3d-shaders-done"), total: mount.getAttribute("data-gosx-scene3d-shaders-total"),
    requested: [...requested].sort(), linked: [...linked].sort(), events };
}
for (const [count, animate] of [[2, true], [4, true], [6, true], [6, false]] as const) {
  test(`WebGPU warm-up compiles all ${count} materials${animate ? "" : " in a still scene"}`, async () => {
    const r = await mounted(count, false, animate);
    assert.equal(r.renderer, "webgpu");
    assert.equal(r.linked.length, count, JSON.stringify(r));
    assert.equal(r.shaders, "ready");
  });
}

test("WebGPU warm-up is not ready while its shaders compile", async () => {
  const r = await mounted(2, true, true);
  assert.equal(r.renderer, "webgpu");
  assert.equal(r.requested.length, 2);
  assert.notEqual(r.shaders, "ready", "ready while nothing is linked");
});
