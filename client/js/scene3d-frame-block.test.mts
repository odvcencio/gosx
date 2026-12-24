import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { FakeWebGLContext, createContext, runScript, bootstrapRuntimeSource, freshFeatureBundleSource, flushAsyncWork } = require("./runtime-test-harness.ts");

const FRAME_BLOCK_BYTES = 320;

// A WebGL2 renderer whose shaders share the frame's settings in a uniform
// block, and a reader for what the last frame put in that block.
function frameBlockHarness(content: "mesh" | "instances") {
  const env = createContext({ enableWebGL2: true, disableCanvas2D: true });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(freshFeatureBundleSource("scene3d"), env.context, "scene3d.js");
  runScript(freshFeatureBundleSource("scene3d-webgl"), env.context, "scene3d-webgl.js");
  const gl = new FakeWebGLContext();
  let block: DataView | null = null;
  const keep = (data: any) => {
    if (data?.byteLength === FRAME_BLOCK_BYTES) block = new DataView(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  };
  Object.assign(gl, {
    UNIFORM_BUFFER: 0x8a11, INVALID_INDEX: 0xffffffff,
    getUniformBlockIndex: (_program: any, name: string) => name === "uboFrame" || name === "SceneFrameUBO" ? 0 : 0xffffffff,
    uniformBlockBinding() {}, bindBufferRange() {}, bindBufferBase() {},
  });
  const { bufferData, bufferSubData } = gl as any;
  (gl as any).bufferData = function(target: any, data: any, ...rest: any[]) { keep(data); return bufferData.call(gl, target, data, ...rest); };
  (gl as any).bufferSubData = function(target: any, offset: any, data: any, ...rest: any[]) { keep(data); return bufferSubData?.call(gl, target, offset, data, ...rest); };
  const canvas = { width: 640, height: 360 };
  const renderer = env.context.__gosx_scene3d_webgl_api.createScenePBRRendererOrFallback(gl, canvas, {});
  const camera = { x: 0, y: 0, z: 6, fov: 60, near: 0.1, far: 100 };
  const api = env.context.__gosx_scene3d_api;
  const meshes = content === "mesh" ? [api.normalizeSceneObject({ id: "box", kind: "box", size: 1, wireframe: false }, 0)] : [];
  const instances = content === "instances" ? [{ id: "boxes", kind: "box", count: 1, width: 1, height: 1, depth: 1, color: "#8090a0", transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }] : [];
  const frame = (environment: any) => {
    renderer.render(api.createSceneRenderBundle(640, 360, "#000000", camera,
      meshes, [], [], [], [], environment, 0, [], instances, [], [], [], 0, false), canvas, {});
    assert.ok(block, "the frame fills the shared block");
    return { hasEnvMap: block!.getUint32(77 * 4, true), hasIBL: block!.getUint32(78 * 4, true) };
  };
  return { frame, dispose: () => renderer.dispose() };
}

// A frame of instanced meshes alone never uploads for the mesh program, but
// must still know what has arrived.
for (const content of ["mesh", "instances"] as const) {
  test(`the first frame does not claim image lighting for spherical harmonics alone: ${content}`, () => {
    const { frame, dispose } = frameBlockHarness(content);
    const sphericalHarmonics = Array.from({ length: 9 }, () => [0.2, 0.2, 0.2]);
    assert.deepEqual(frame({ ambientIntensity: 0.15, ibl: { sphericalHarmonics } }), { hasEnvMap: 0, hasIBL: 0 });
    dispose();
  });

  test(`an environment map lights the first frame after it arrives: ${content}`, async () => {
    const { frame, dispose } = frameBlockHarness(content);
    const environment = { ambientIntensity: 0.15, envMap: "/hdri/studio.png", envIntensity: 1 };
    assert.deepEqual(frame(environment), { hasEnvMap: 0, hasIBL: 0 });
    await flushAsyncWork();
    await flushAsyncWork();
    assert.deepEqual(frame(environment), { hasEnvMap: 1, hasIBL: 0 }, "a still scene draws no later frame");
    assert.deepEqual(frame({ ambientIntensity: 0.15 }), { hasEnvMap: 0, hasIBL: 0 });
    dispose();
  });
}
