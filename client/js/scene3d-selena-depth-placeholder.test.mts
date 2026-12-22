// A Selena material that samples the scene depth binds a 1x1 placeholder while
// there is no depth copy. The renderer owns that texture, so closing the scene
// must free it.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const H = require("./runtime-test-harness.ts");

const code = `@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(0) @binding(2) var sceneDepthSampler: sampler;
@vertex fn vertexMain() -> @builtin(position) vec4f { return vec4f(0.0); }
@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }`;
const depthMaterial = {
  materialKind: "custom", shaderBackend: "selena", customVertex: "x", customFragment: "x", customVertexWGSL: code, customFragmentWGSL: code,
  shaderLayout: { schemaVersion: "selena.descriptor.v1", languageVersion: "selena.lang.v1", material: "Depth", kind: "mesh",
    entryPoints: { vertex: "vertexMain", fragment: "fragmentMain" }, attributes: [{ location: 0, name: "position", type: "vec3" }],
    textures: [{ name: "sceneDepth", engine: "opaqueDepth", wgsl: { textureBinding: 1, samplerBinding: 2 } }],
    uniformBlock: { size: 64, fields: [{ name: "mvp", type: "mat4", offset: 0, size: 64 }], defaults: [] }, wgsl: { group: 0, binding: 0 }, metal: { buffer: 0 } },
};

test("closing a scene frees the placeholder of a material that reads the scene depth", async () => {
  const mount = new H.FakeElement("div", null);
  mount.id = "scene-depth";
  const fake = H.makeFakeGPUDevice({ renderBundles: true });
  const chunks: any = {};
  for (const name of ["engines", "scene3d-webgpu", "scene3d-postfx-webgpu", "scene3d-compute", "scene3d-webgl", "scene3d-postfx-webgl"]) {
    chunks[`/gosx/bootstrap-feature-${name}.js`] = { text: H.freshFeatureBundleSource(name) };
  }
  const env = H.createContext({ elements: [mount], enableWebGPU: true, enableWebGL2: true,
    navigatorGPU: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => fake.device }), getPreferredCanvasFormat: () => "rgba8unorm" },
    createWebGPUContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({ __kind: "canvasTextureView" }) }) }),
    fetchRoutes: chunks,
    manifest: H.scene3dWebGLSplitManifest("scene-depth", { preferWebGPU: true, autoRotate: true,
      scene: { backendCaps: { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] },
        objects: [{ id: "crate", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false, ...depthMaterial }] } }) });
  env.context.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  env.context.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const raf = H.installManualRAF(env.context);
  H.runScript(H.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  H.runScript(H.bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await H.flushAsyncWork(); await H.flushSceneInitialFrameBoundary(raf); await H.flushAsyncWork();
  for (let i = 1; i < 24; i++) { raf.flush(16 * i); await H.flushAsyncWork(); }
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  const placeholders = fake.state.textures.filter((texture: any) => texture.desc.format === "depth32float" && texture.desc.size[0] === 1 && texture.desc.size.length === 3 && texture.desc.usage === 4);
  assert.equal(placeholders.length, 1, "the material bound one placeholder");
  assert.ok(!placeholders[0].destroyed);
  env.context.__gosx.engines.get("gosx-engine-scene-depth").handle.dispose();
  assert.ok(placeholders[0].destroyed, "closing the scene frees it");
});
