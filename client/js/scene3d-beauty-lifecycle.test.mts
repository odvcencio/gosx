import { createRequire } from "node:module";
// Resource lifetime of StudioIBL, PlanarReflector and Optics: a steady frame
// creates nothing, and resize, disable and dispose free what was created.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
const require = createRequire(import.meta.url);
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");

const runtime = (name: string): string => stripTypeScriptTypes(readFileSync(new URL(`../runtime/scene3d/${name}`, import.meta.url), "utf8"))
  .replace(/^export (?=(async )?(function|const|class))/gm, "")
  .replace(/^export \{[^}]*\};?$/gm, "");

function loadChunk(...files: string[]): any {
  const context = vm.createContext({ window: {}, console });
  vm.runInContext(files.map(runtime).join("\n"), context);
  return context.window;
}

function fakeDevice() {
  const made: string[] = [], live = new Set<object>(), writes: number[] = [];
  const resource = (kind: string, extra: object = {}) => {
    made.push(kind);
    const value = { kind, destroy() { live.delete(value); }, createView() { return { of: value }; }, ...extra };
    if (kind === "buffer" || kind === "texture") live.add(value);
    return value;
  };
  const pipeline = () => resource("pipeline", { getBindGroupLayout: () => ({}) });
  const device = checkGPUBindings({
    queue: { writeBuffer(_buffer: unknown, offset: number) { writes.push(offset); } },
    createBuffer: () => resource("buffer"),
    createTexture: () => resource("texture"),
    createSampler: () => resource("sampler"),
    createShaderModule: () => resource("module"),
    createBindGroup: (descriptor: object) => resource("group", { descriptor }),
    createComputePipeline: pipeline,
    createRenderPipeline: pipeline,
  });
  return { device, made, live, writes };
}

const pass = () => ({ setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, dispatchWorkgroups() {}, draw() {}, end() {} });
const encoder = () => {
  const labels: string[] = [];
  const begin = (descriptor: { label: string }) => { labels.push(descriptor.label); return pass(); };
  return { labels, beginRenderPass: begin, beginComputePass: begin };
};

// The host is the renderer chunk's own function, so the test runs the real one.
const dispatchSource = stripTypeScriptTypes(readWebGPULazyDispatchSource());
const hostStart = dispatchSource.indexOf("function wgpuLazyStudioHost");
const hostSource = dispatchSource.slice(hostStart, dispatchSource.indexOf("\n}\n", hostStart) + 2);
const studioHost = vm.runInNewContext(`(${hostSource})`) as (renderer: object) => object;

function studioOwner() {
  return {
    uniformState: { iblResources: { key: "", active: false } as any, _envUniformU: new Uint32Array(20) },
    gpuRes: { envUniformBuffer: {} },
  };
}

test("studio maps are generated once per preset and freed when turned off", () => {
  const api = loadChunk("studio-ibl-wgpu.mts", "studio-ibl-bridge.ts").__gosx_scene3d_studio_ibl_api;
  const gpu = fakeDevice(), owner = studioOwner();
  const frame = (preset: string, environment: object = {}) => {
    const commands = encoder();
    api.renderStudioIBLFrame({ owner, device: gpu.device, encoder: commands, environmentHost: studioHost(Object.assign(owner, { device: gpu.device })), environment: { studioIBL: { enabled: true, preset }, ...environment }, frame: {} });
    return commands.labels.length;
  };
  assert.ok(frame("studio") > 0, "the first frame generates the maps");
  assert.equal(owner.uniformState.iblResources.active, true);
  assert.equal(owner.uniformState._envUniformU[14], 2, "the shader is told to sample them");
  const afterFirst = gpu.made.length;
  assert.equal(frame("studio"), 0);
  assert.equal(gpu.made.length, afterFirst, "a steady frame creates nothing");
  const live = gpu.live.size;
  assert.ok(frame("sunset") > 0, "a new preset regenerates");
  assert.equal(gpu.live.size, live, "and frees the buffers of the previous one");

  assert.equal(frame("sunset", { envMap: "/authored.jpg" }), 0);
  assert.equal(owner.uniformState.iblResources.active, false, "an authored map wins");
  assert.equal(gpu.live.size, 0, "so the studio maps are freed");

  frame("studio");
  api.disposeStudioIBL(owner);
  assert.equal(gpu.live.size, 0);
  assert.equal(owner.uniformState.iblResources.key, "");
});

const floor = new Float32Array([-1, 0, -1, -1, 0, 1, 1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0, -1]);

function mirrorContext(gpu: ReturnType<typeof fakeDevice>, owner: object, width: number, drawn: string[]) {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const frameData = new Float32Array(40);
  frameData.set(identity, 0);
  frameData[13] = -3; // view: camera 3 units up
  frameData[14] = -5; // and 5 units back, so that the floor is in view
  frameData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0], 16);
  frameData.set([0, 3, 5], 32);
  return {
    owner, device: gpu.device, encoder: encoder(), width, height: 100, frame: {},
    environment: { planarReflector: { enabled: true, roughness: 0.5 } },
    bundle: { meshObjects: [{ id: "floor", kind: "plane", directVertices: true, vertices: { positions: floor, count: 6 }, modelMatrix: identity }] },
    mirrorScene: { frameData, format: "rgba16float", samples: 4, specular: false, draw(_pass: unknown, _buffer: unknown, id: string) { drawn.push(id); } },
  };
}

test("the planar reflector reuses its targets, and frees them on resize and disposal", () => {
  const api = loadChunk("planar-reflector-wgpu.mts", "planar-reflector-bridge.ts").__gosx_scene3d_planar_reflector_api;
  const gpu = fakeDevice(), owner = {}, drawn: string[] = [];
  const draw = () => api.drawPlanarReflectorMainPass({ owner, device: gpu.device, pass: pass(), frameUniforms,
    target: { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 } });
  const frameUniforms = {};
  const frame = (width: number) => { api.renderPlanarReflectorFrame(mirrorContext(gpu, owner, width, drawn)); draw(); };

  frame(160);
  assert.deepEqual(drawn, ["floor"], "the first plane is the mirror, and it is left out of its own reflection");
  const made = gpu.made.length, live = gpu.live.size;
  frame(160);
  frame(160);
  assert.equal(gpu.made.length, made, "steady frames create nothing");

  frame(320);
  assert.equal(gpu.live.size, live, "a resize frees the old targets");
  api.disposePlanarReflector(owner);
  assert.equal(gpu.live.size, 0, "disposal frees everything");
});

test("the studio generator reads the intensity from the field the controller writes", () => {
  const context = vm.createContext({ console });
  vm.runInContext(runtime("studio-ibl-wgpu.mts") + "\nglobalThis.api = { createStudioIBLController, STUDIO_IBL_GENERATE_WGSL };", context);
  const api = context.api as any, gpu = fakeDevice(), uploads: Uint8Array[] = [];
  (gpu.device as any).queue.writeBuffer = (_buffer: unknown, _offset: number, data: Uint8Array) => { uploads.push(data); };
  api.createStudioIBLController(gpu.device).generate(encoder(), "studio");
  const field = /max\(color \* params\.control\.([xyzw])/.exec(api.STUDIO_IBL_GENERATE_WGSL)![1]!;
  const generate = uploads[0]!;
  const value = new Float32Array(generate.buffer, generate.byteOffset, 8)[4 + "xyzw".indexOf(field)]!;
  assert.equal(value, 1, "the studio preset has intensity 1; 0 would generate black maps");
});

test("an off-screen mirror costs nothing, and a sharp mirror has no blur textures", () => {
  const api = loadChunk("planar-reflector-wgpu.mts", "planar-reflector-bridge.ts").__gosx_scene3d_planar_reflector_api;
  const gpu = fakeDevice(), owner = {}, drawn: string[] = [];
  const context = (roughness: number, shift: number) => {
    const ctx = mirrorContext(gpu, owner, 160, drawn);
    ctx.environment.planarReflector.roughness = roughness;
    ctx.mirrorScene.frameData[12] = shift; // the camera slides off to one side
    return ctx;
  };
  const sharp = context(0, 0);
  sharp.mirrorScene.samples = 1;
  api.renderPlanarReflectorFrame(sharp);
  assert.deepEqual(sharp.encoder.labels, ["planar-reflector-mirror"]);
  assert.equal(gpu.made.filter((kind) => kind === "texture").length, 2, "the mirror image and its depth, nothing for blurring");

  drawn.length = 0;
  const away = context(0, 50);
  api.renderPlanarReflectorFrame(away);
  assert.deepEqual(away.encoder.labels, [], "no second pass for a mirror outside the view");
  assert.deepEqual(drawn, []);
  let draws = 0;
  api.drawPlanarReflectorMainPass({ owner, device: gpu.device, pass: { ...pass(), draw() { draws++; } }, frameUniforms: {},
    target: { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 } });
  assert.equal(draws, 0);
  api.disposePlanarReflector(owner);
  assert.equal(gpu.live.size, 0);
});

test("an indexed mirror reflects on all of its surface", () => {
  const api = loadChunk("planar-reflector-wgpu.mts", "planar-reflector-bridge.ts").__gosx_scene3d_planar_reflector_api;
  const gpu = fakeDevice(), owner = {}, ctx = mirrorContext(gpu, owner, 160, []);
  const quad = new Float32Array([-1, 0, -1, -1, 0, 1, 1, 0, 1, 1, 0, -1]);
  Object.assign(ctx.bundle.meshObjects[0]!, { vertices: { positions: quad, count: 4, indices: new Uint32Array([0, 1, 2, 0, 2, 3]) } });
  api.renderPlanarReflectorFrame(ctx);
  let vertices = 0;
  api.drawPlanarReflectorMainPass({ owner, device: gpu.device, pass: { ...pass(), draw(count: number) { vertices = count; } }, frameUniforms: {},
    target: { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 } });
  assert.equal(vertices, 6, "two triangles");
});
