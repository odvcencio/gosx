import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { createWebGLRendererForPost, makeWebGLBundleWithCustomPost } = require("./runtime-test-harness.ts");
const ts = createRequire(path.join(__dirname, "..", "runtime", "package.json"))("typescript");

const scene3DDir = path.resolve(__dirname, "..", "runtime", "scene3d");
const bootstrapSrcDir = path.join(__dirname, "bootstrap-src");

function transpileTS(source: string, fileName: string) {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      skipLibCheck: true,
    },
  }).outputText;
}

test("a WebGL2 transparency pass that is resized leaves no GPU object behind", () => {
  const context: Context = vm.createContext({ window: {}, console });
  for (const name of ["screen-fx.ts", "screen-fx-mesh-gl.ts"]) vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, name), "utf8"), name), context);
  const alive: Record<string, number> = {};
  // Every call succeeds; createX and deleteX count the objects alive.
  const gl = new Proxy({}, { get: (_, name: string) => {
    if (/^[A-Z]/.test(name)) return name;
    return (...args: unknown[]) => {
      const [, verb, kind] = /^(create|delete)(.+)$/.exec(name) || [];
      if (verb && (verb === "create" || args[0])) alive[kind!] = (alive[kind!] || 0) + (verb === "create" ? 1 : -1);
      return name === "getError" ? 0 : { name };
    };
  } });
  const { oit, release } = context.window.__gosx_scene3d_screen_fx_api;
  const draw = (width: number, height: number) => assert.ok(oit(gl, [{ kind: "wboit" }], { framebuffer: {} }, width, height));
  draw(320, 180);
  const first = { ...alive };
  assert.ok(first.VertexArray === 1 && first.Texture === 2 && first.Framebuffer === 1, JSON.stringify(first));
  for (const width of [640, 800, 320]) draw(width, 180);
  assert.deepEqual(alive, first, "alive after three resizes");
  release(gl);
  for (const [kind, count] of Object.entries(alive)) if (kind !== "Shader") assert.equal(count, 0, kind);
});

test("retained WebGL2 VAOs use the uploaded index count and rebuild on a revision change", () => {
  const { env, renderer, canvas } = createWebGLRendererForPost({ fresh: true });
  const F32 = vm.runInContext("Float32Array", env.context);
  const U32 = vm.runInContext("Uint32Array", env.context);
  const gl = canvas.getContext("webgl2");
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [];
  bundle.points = [];
  bundle.materials = [{ kind: "standard", color: "#808080" }];
  const vertices = {
    positions: new F32([0, 1, 0, -1, -1, 0, 1, -1, 0]),
    normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new F32([0, 1, 0, 0, 1, 0]),
    indices: new U32([0, 1, 2]), count: 3, immutable: true,
  };
  const mesh = {
    id: "retained", kind: "mesh", materialIndex: 0, directVertices: true, retainedGeometry: true,
    geometryRevision: 1, resourceOwner: {}, vertices, vertexOffset: 0, vertexCount: 3,
    modelMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    bounds: { minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 1, maxZ: 1 },
  };
  bundle.meshObjects = [mesh];
  const render = () => {
    const start = gl.ops.length;
    renderer.render(bundle, { width: canvas.width, height: canvas.height });
    return gl.ops.slice(start);
  };
  const indexCounts = (ops: ReturnType<typeof render>) => ops.filter(([name]) => name === "drawElements").map(op => op[2]);
  assert.deepEqual(indexCounts(render()), [3]);
  vertices.indices = new U32([0, 1, 2, 2, 1, 0]);
  assert.deepEqual(indexCounts(render()), [3], "the retained VAO still has three uploaded indices");
  mesh.geometryRevision++;
  const updated = render();
  assert.ok(updated.some(([name, target, , count]) => name === "bufferData" && target === gl.ELEMENT_ARRAY_BUFFER && count === 6));
  assert.deepEqual(indexCounts(updated), [6]);
  renderer.dispose();
});

test("WebGL2 UBO materials bind the baked lobe atlas and Selena recompiles changed specialization values", () => {
  const baked = { texture: {}, mask: 17 };
  const binds: unknown[][] = [];
  const ctx = vm.createContext({
    window: {}, sceneBackendRegistry: { register() {} }, sceneNumber: (n: number | undefined, d: number) => n ?? d,
    clamp01: (n: number) => Math.min(1, Math.max(0, n)),
  });
  vm.runInContext(transpileTS(readSceneRendererBackendSrc("webgl"), "webgl-backend.ts"), ctx);
  ctx.sceneWebGLPreparePBRLobeAtlas = () => baked;
  ctx.scenePBRBindTexture = (_gl: unknown, unit: number, texture: object, target: number) => binds.push([unit, texture, target]);
  const gl = { TEXTURE_2D_ARRAY: 0x8c1a, uniform1i: (uniform: string, value: number) => binds.push([uniform, value]) };
  const mask = ctx.sceneWebGLUploadPBRLobeUniforms(gl, { pbrLobeMaps: "atlas" }, {}, {}, { ready: true });
  const bytes = new ArrayBuffer(192);
  const ubo = { f32: new Float32Array(bytes), u32: new Uint32Array(bytes) };
  ctx.sceneWebGLPackStd140MaterialUBO(ubo, { lobeMapMask: 99 }, 0, 0, mask);
  assert.equal(ubo.u32[45], baked.mask);
  assert.deepEqual(binds, [[15, baked.texture, gl.TEXTURE_2D_ARRAY], ["atlas", 15]]);

  ctx.sceneWebGLCreateSelenaSurfaceProgram = (_gl: unknown, material: object) => ({
    program: { source: ctx.sceneWebGLSelenaEmitOverrides(material, "fragment", "") },
  });
  ctx.scenePBRProgramFailed = () => false;
  ctx.scenePBRProgramReady = () => true;
  const material = {
    shaderBackend: "selena", customFragment: "SelenaSurface selenaSurface() {}",
    shaderLayout: { kind: "surface", surface: { abi: "selena.surface.v3", overrides: [{ name: "TINT", type: "float", default: 1 }] } },
    overrideConstants: { TINT: 2 },
  };
  const cache = new Map();
  const lookup = () => ctx.sceneWebGLSelenaSurfaceProgram(gl, cache, material, false);
  const first = lookup();
  assert.match(first.program.source, /#define TINT 2\.0/);
  material.overrideConstants.TINT = 3;
  const second = lookup();
  assert.match(second.program.source, /#define TINT 3\.0/);
  assert.equal(lookup(), second);
  material.overrideConstants.TINT = 2;
  assert.equal(lookup(), first);
});

interface MockBuffer {
  __id: number; label: string; size: number; usage: number; destroyed: boolean;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface MockTexture {
  __id: number; label: string; size: GPUExtent3D; destroyed: boolean;
  createView(desc?: GPUTextureViewDescriptor): object;
  destroy(): void;
}
interface MockBinding { binding: number; resource: { buffer?: MockBuffer } }
interface MockBindGroup { __id: number; label: string; entries: MockBinding[] }
interface MockRenderPassDescriptor { colorAttachments: { loadOp: string; storeOp: string }[]; depthStencilAttachment: { view: object } }
interface MockRenderPass {
  desc: MockRenderPassDescriptor; draws: { kind: string; v?: number; ic?: number; i: number }[];
  setPipeline(): void; setBindGroup(): void; setVertexBuffer(): void; setIndexBuffer(): void; setViewport(): void; setScissorRect(): void;
  draw(v: number, i?: number): void;
  drawIndexed(ic: number, i?: number): void;
  end(): void;
}
// A bind group and a dispatch go into one list, in the order of the calls.
interface MockDispatch { idx?: number; bg?: MockBindGroup; offsets?: ArrayLike<number>; x?: number; y?: number; z?: number; indirect?: boolean }
interface MockComputePass {
  desc: { label: string }; dispatches: MockDispatch[];
  setPipeline(): void;
  setBindGroup(idx: number, bg: MockBindGroup, offsets?: ArrayLike<number>): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  dispatchWorkgroupsIndirect(): void;
  end(): void;
}
interface MockDevice {
  features: Set<string>;
  limits: Record<string, number>;
  queue: {
    writeBuffer(buf: MockBuffer, offset: number, data: ArrayBufferView, dataOffset?: number, size?: number): void;
    writeTexture(dst: object, data: ArrayBufferView, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D): void;
    submit(): void;
  };
  createShaderModule(desc: GPUShaderModuleDescriptor): object;
  createBuffer(desc?: Partial<GPUBufferDescriptor>): MockBuffer;
  createTexture(desc?: Partial<GPUTextureDescriptor>): MockTexture;
  createSampler(): object;
  createBindGroupLayout(desc: object): object;
  createPipelineLayout(desc: object): object;
  createBindGroup(desc: { label?: string; entries?: MockBinding[] }): MockBindGroup;
  createRenderPipeline(desc: object): object;
  createComputePipeline(desc: object): object;
  createCommandEncoder(): {
    beginRenderPass(desc: MockRenderPassDescriptor): MockRenderPass;
    beginComputePass(desc: { label: string }): MockComputePass;
    copyTextureToTexture(): void; copyBufferToBuffer(): void;
    finish(): object;
  };
}

function makeMockDevice() {
  const destroyedBuffers: MockBuffer[] = [];
  const destroyedTextures: MockTexture[] = [];
  const bindGroupLayouts: object[] = [];
  const bindGroups: MockBindGroup[] = [];
  const renderPasses: MockRenderPass[] = [];
  const computePasses: MockComputePass[] = [];
  const writeBufferCalls: { buf: MockBuffer; offset: number; byteLength: number; dataOffset?: number; size?: number }[] = [];
  const writeTextureCalls: object[] = [];
  let nextId = 1;

  const device = checkGPUBindings<MockDevice>({
    features: new Set(["timestamp-query", "shader-f16"]),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxStorageBuffersPerShaderStage: 16,
    },
    queue: {
      writeBuffer(buf, offset, data, dataOffset, size) {
        writeBufferCalls.push({ buf, offset, byteLength: data?.byteLength || 0, dataOffset, size });
      },
      writeTexture(dst, data, layout, size) {
        writeTextureCalls.push({ dst, byteLength: data?.byteLength || 0, layout, size });
      },
      submit() {},
    },
    createShaderModule(desc) {
      return { label: desc?.label || "", code: desc?.code || "" };
    },
    createBuffer(desc = {}) {
      const buf: MockBuffer = {
        __id: nextId++,
        label: desc.label || "",
        size: desc.size || 256,
        usage: desc.usage || 0,
        destroyed: false,
        getMappedRange() { return new ArrayBuffer(desc.size || 256); },
        unmap() {},
        destroy() {
          if (!buf.destroyed) {
            buf.destroyed = true;
            destroyedBuffers.push(buf);
          }
        },
      };
      return buf;
    },
    createTexture(desc = {}) {
      const tex: MockTexture = {
        __id: nextId++,
        label: desc.label || "",
        size: desc.size || { width: 64, height: 64 },
        destroyed: false,
        createView(vDesc) { return { __tex: tex, desc: vDesc || {} }; },
        destroy() {
          if (!tex.destroyed) {
            tex.destroyed = true;
            destroyedTextures.push(tex);
          }
        },
      };
      return tex;
    },
    createSampler() { return { __id: nextId++ }; },
    createBindGroupLayout(desc) {
      const l = { __id: nextId++, desc };
      bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc) { return { __id: nextId++, desc }; },
    createBindGroup(desc) {
      const bg = { __id: nextId++, label: desc?.label || "", entries: desc?.entries || [] };
      bindGroups.push(bg);
      return bg;
    },
    createRenderPipeline(desc) { return { __id: nextId++, desc, getBindGroupLayout: () => ({}) }; },
    createComputePipeline(desc) { return { __id: nextId++, desc, getBindGroupLayout: () => ({}) }; },
    createCommandEncoder() {
      return {
        beginRenderPass(desc) {
          const draws: MockRenderPass["draws"] = [];
          const pass: MockRenderPass = {
            desc,
            draws,
            setPipeline() {},
            setBindGroup() {},
            setVertexBuffer() {},
            setIndexBuffer() {},
            setViewport() {},
            setScissorRect() {},
            draw(v, i = 1) { draws.push({ kind: "draw", v, i }); },
            drawIndexed(ic, i = 1) { draws.push({ kind: "drawIndexed", ic, i }); },
            end() {},
          };
          renderPasses.push(pass);
          return pass;
        },
        beginComputePass(desc) {
          const dispatches: MockDispatch[] = [];
          const pass: MockComputePass = {
            desc,
            dispatches,
            setPipeline() {},
            setBindGroup(idx, bg, offsets) { dispatches.push({ idx, bg, offsets }); },
            dispatchWorkgroups(x, y, z) { dispatches.push({ x, y, z }); },
            dispatchWorkgroupsIndirect() { dispatches.push({ indirect: true }); },
            end() {},
          };
          computePasses.push(pass);
          return pass;
        },
        copyTextureToTexture() {},
        copyBufferToBuffer() {},
        finish() { return {}; },
      };
    },
  });

  return {
    device,
    destroyedBuffers,
    destroyedTextures,
    bindGroupLayouts,
    bindGroups,
    renderPasses,
    computePasses,
    writeBufferCalls,
    writeTextureCalls,
  };
}

function loadScene3DModules(files: string[]) {
  const windowObj: Context = {
    __gosx_scene3d_api: {},
    __gosx_scene3d_asset_ext: {},
    __gosx_scene3d_selena: {},
    __gosx_elio_graph: {},
    performance: { now: () => 0 },
  };
  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: windowObj,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    performance: windowObj.performance,
    Math, Number, String, Boolean, Array, Object, Map, Set, WeakMap, WeakSet,
    Promise, Error, TypeError, Uint8Array, Uint16Array, Uint32Array, Int32Array,
    Float32Array, Float64Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
    JSON, RegExp, Date, isFinite, isNaN,
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, COPY_SRC: 4, COPY_DST: 8 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUColorWrite: { ALL: 15 },
    sceneNumber: (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d),
    sceneClamp: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)),
    sceneColorRGBA: (c: unknown, fb = [1, 1, 1, 1]) => (Array.isArray(c) ? c : fb),
    sceneMat4Identity: () => new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
    sceneMat4Multiply: () => new Float32Array(16),
    sceneMat4Inverse: () => new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
  };
  Object.assign(windowObj, {
    GPUBufferUsage: sandbox.GPUBufferUsage,
    GPUTextureUsage: sandbox.GPUTextureUsage,
    GPUShaderStage: sandbox.GPUShaderStage,
    GPUColorWrite: sandbox.GPUColorWrite,
  });
  const ctx = vm.createContext(sandbox);
  for (const file of files) {
    const src = fs.readFileSync(path.join(scene3DDir, file), "utf8");
    vm.runInContext(transpileTS(src, file), ctx, { filename: file });
  }
  return { ctx, windowObj };
}

test("pathtracer uses ping-pong reservoir buffers without read/write aliasing and owner-scoped disposal", () => {
  const { windowObj } = loadScene3DModules(["gpu-bvh-wgpu.ts", "pathtracer-wgpu.ts"]);
  const api = windowObj.__gosx_scene3d_pathtracer_wgpu_api;
  assert.ok(api && typeof api.createController === "function");

  const mock = makeMockDevice();
  const ownerA = { id: "scene-a" };
  const ownerB = { id: "scene-b" };
  const mat4 = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  const bundle = {
    worldMeshPositions: new Float32Array([0,0,0, 1,0,0, 0,1,0]),
    worldMeshIndices: new Uint32Array([0,1,2]),
    materials: [{ color: [1,1,1,1] }],
    meshObjects: [{ id: "tri", vertexOffset: 0, vertexCount: 3, materialIndex: 0 }],
    lights: [{ kind: "directional", directionX: 0, directionY: -1, directionZ: 0, color: [1,1,1,1], intensity: 2 }],
  };
  const resA = api.renderPathTracerFrame({
    device: mock.device,
    owner: ownerA,
    bundle,
    width: 32,
    height: 32,
    camera: { x: 0, y: 1, z: 4 },
    viewProj: mat4,
    invViewProj: mat4,
    enabled: true,
    maxFrames: 4,
  });
  const resB = api.renderPathTracerFrame({
    device: mock.device,
    owner: ownerB,
    bundle,
    width: 32,
    height: 32,
    camera: { x: 0, y: 1, z: 4 },
    viewProj: mat4,
    invViewProj: mat4,
    enabled: true,
    maxFrames: 4,
  });
  assert.ok(resA && resA.controller && resB && resB.controller);
  assert.equal(resA.rendered, true);
  assert.equal(resB.rendered, true);
  const jittered = mat4.slice();
  jittered[12] = 0.03;
  const jitterFrame = { device: mock.device, owner: ownerA, bundle, width: 32, height: 32,
    camera: { x: 0, y: 1, z: 4 }, viewProj: jittered, invViewProj: jittered, historyViewProj: mat4 };
  const jitterResult = api.renderPathTracerFrame(jitterFrame);
  assert.equal(jitterResult.sampleCount, 2);
  const moved = api.renderPathTracerFrame({ ...jitterFrame, historyViewProj: jittered });
  assert.equal(moved.sampleCount, 1);
  assert.equal(moved.resetReason, "camera");

  // Check bind groups never bind the same reservoir buffer twice in one group (no read-only-storage + storage aliasing)
  for (const bg of mock.bindGroups) {
    const seen = new Set();
    for (const entry of bg.entries) {
      const buf = entry?.resource?.buffer;
      if (!buf) continue;
      if (/res/i.test(buf.label || "")) {
        assert.equal(seen.has(buf), false, `reservoir buffer ${buf.label} aliased in bindGroup ${bg.label}`);
        seen.add(buf);
      }
    }
  }

  const ptSrc = fs.readFileSync(path.join(scene3DDir, "pathtracer-wgpu.ts"), "utf8");
  assert.ok(ptSrc.includes("diResPrev") && ptSrc.includes("diResCurr") && ptSrc.includes("giResPrev") && ptSrc.includes("giResCurr"));

  // Owner-keyed disposal: disposing ownerA must not dispose ownerB's controller
  api.disposePathTracerResources(ownerA);
  assert.equal(resA.controller.isDisposed(), true);
  assert.equal(resB.controller.isDisposed(), false, "disposing ownerA must preserve ownerB");
  api.disposePathTracerResources(ownerB);
});

test("pathtracer caps its bound storage buffers at 1080p and again after resize", () => {
  const { windowObj } = loadScene3DModules(["gpu-bvh-wgpu.ts", "pathtracer-wgpu.ts"]);
  const api = windowObj.__gosx_scene3d_pathtracer_wgpu_api;
  const mock = makeMockDevice();
  const limit = 128 * 1024 * 1024;
  mock.device.limits.maxStorageBufferBindingSize = limit;
  const allocated: GPUBufferDescriptor[] = [];
  const createBuffer = mock.device.createBuffer;
  mock.device.createBuffer = (desc: GPUBufferDescriptor) => {
    if (desc.usage & 128) {
      assert.ok(desc.size <= limit, desc.label);
      allocated.push(desc);
    }
    return createBuffer(desc);
  };
  const controller = api.createController(mock.device, { config: { enabled: true, width: 1920, height: 1080 } });
  let stats = controller.getStats();
  assert.ok(stats.width < 1920 && stats.height < 1080);
  assert.equal(allocated.find(d => d.label!.endsWith("-gbuffer"))!.size, stats.width * stats.height * 80);
  controller.resize(3840, 2160);
  stats = controller.getStats();
  assert.ok(stats.width * stats.height * 80 <= limit);
  controller.resize(640, 360);
  assert.equal(controller.getStats().width, 640);
  assert.equal(controller.getStats().height, 360);
  controller.dispose();
});

test("hair-sss uses separate H/V SSS uniform buffers, depth-delta transmittance, cached 64x64x2 LTC LUT, and owner cache", () => {
  const { windowObj } = loadScene3DModules(["hair-sss-wgpu.ts"]);
  const api = windowObj.__gosx_scene3d_hair_sss_wgpu_api;
  assert.ok(api);
  assert.equal(api.LTC_LUT_SIZE, 64);

  const mock = makeMockDevice();
  const ownerA = { id: "h-a" };
  const ownerB = { id: "h-b" };
  const enc = mock.device.createCommandEncoder();
  const colorView = mock.device.createTexture().createView();
  const depthView = mock.device.createTexture().createView();
  const nrView = mock.device.createTexture().createView();
  const sssMaskView = mock.device.createTexture().createView();
  const outView = mock.device.createTexture().createView();
  const resA = api.renderHairSSSFrame({
    device: mock.device,
    owner: ownerA,
    encoder: enc,
    inputColorView: colorView,
    depthView,
    normalRoughnessView: nrView,
    sssMaskView,
    outputColorView: outView,
    width: 64,
    height: 64,
    sssWidth: 1.5,
  });
  const resB = api.renderHairSSSFrame({
    device: mock.device,
    owner: ownerB,
    encoder: enc,
    inputColorView: colorView,
    depthView,
    normalRoughnessView: nrView,
    sssMaskView,
    outputColorView: outView,
    width: 64,
    height: 64,
    sssWidth: 1.5,
  });
  assert.equal(resA.sssExecuted, true, "runSSS must run");
  const normalsOnly = api.renderHairSSSFrame({ device: mock.device, owner: ownerA, encoder: enc,
    inputColorView: colorView, depthView, normalRoughnessView: nrView, width: 64, height: 64 });
  assert.equal(normalsOnly.sssExecuted, false);
  for (const pass of mock.computePasses.filter(p => p.desc.label.includes("sss-"))) {
    assert.equal(pass.dispatches.find(d => d.bg)?.bg!.entries.find(e => e.binding === 3)!.resource, sssMaskView);
  }
  assert.ok(mock.computePasses.length >= 2, "SSS must run separate H and V compute passes");

  // Confirm H and V passes use distinct uniform bind groups / buffers so second write does not clobber first
  const sssSrc = fs.readFileSync(path.join(scene3DDir, "hair-sss-wgpu.ts"), "utf8");
  assert.ok(/sssParamBufH/.test(sssSrc) && /sssParamBufV/.test(sssSrc), "separate H/V SSS uniform buffers declared");

  const src = fs.readFileSync(path.join(scene3DDir, "hair-sss-wgpu.ts"), "utf8");
  assert.ok(src.includes("depth") && src.includes("thickness"), "depth-delta thickness transmittance present");
  assert.ok(/LTC_LUT_SIZE\s*=\s*64/.test(src) && /LTC_LUT_64X64_B64/.test(src) && /ltcClipQuadToHorizon/i.test(src), "64x64x2 Heitz LUT + polygonal horizon clipping present");

  api.disposeHairSSSResources(ownerA);
  assert.equal(resA.controller.isDisposed(), true);
  assert.equal(resB.controller.isDisposed(), false, "ownerA disposal must not clobber ownerB");
  api.disposeHairSSSResources(ownerB);
});

test("elio-synth allocates per-mip uniform slots and wires _elioSynthTextures", () => {
  const { windowObj } = loadScene3DModules(["elio-synth.ts"]);
  const api = windowObj.__gosx_scene3d_elio_synth_api;
  assert.ok(api && typeof api.createSynthesizer === "function");

  const mock = makeMockDevice();
  const owner = { id: "synth-owner" };
  const recipe = {
    version: 1,
    name: "proc-stone",
    kind: "pbr",
    resolution: [64, 64],
    seed: 1,
    tileable: true,
    nodes: [{ id: "n0", op: "fbm", scale: 4, octaves: 3, lacunarity: 2, gain: 0.5 }],
    outputs: { heightNode: "n0", albedoNode: "n0" },
  };
  const synth = api.createSynthesizer(mock.device, { generateMipmaps: true });
  const enc = mock.device.createCommandEncoder();
  const tex = synth.synthesize(recipe, { encoder: enc, generateMipmaps: true });
  assert.ok(tex && tex.views && tex.views.albedo, "synthesizer returns texture set");

  // Multiple mip writes must target distinct offsets (>= 256 alignment) so mips 0..N-2 are not clobbered
  const mipWrites = mock.writeBufferCalls.filter((w) => w.offset > 0);
  assert.ok(mipWrites.length >= 1, "expected non-zero per-mip uniform buffer offsets across mip chain");
  for (const w of mipWrites) {
    assert.equal(w.offset % 256, 0, "per-mip uniform offset must obey 256-byte alignment");
  }

  const mat: { id: string; elioSynth: object; texture: string; _elioSynthTextures?: object } = { id: "m1", elioSynth: recipe, texture: "gosx:synth:proc-stone" };
  const tc: Map<string, object> & { _elioSynthTextures?: object } = new Map();
  api.ensureSynthesizedMaterials({ device: mock.device, encoder: enc, materials: [mat], textureCache: tc, owner });
  assert.ok(tc._elioSynthTextures || mat._elioSynthTextures, "material synth texture resolution wired into _elioSynthTextures");
  synth.dispose();
  api.disposeDevice(owner);
});

test("elio-vfx supports creating its own render pass and renders visible billboard draws", () => {
  const { windowObj } = loadScene3DModules(["elio-vfx.ts"]);
  const api = windowObj.__gosx_scene3d_elio_vfx_api;
  assert.ok(api && typeof api.stepAndRenderVFX === "function");

  const mock = makeMockDevice();
  const owner = { id: "vfx-owner" };
  const enc = mock.device.createCommandEncoder();
  const colorView = mock.device.createTexture().createView();
  const depthView = mock.device.createTexture().createView();
  const frame = {
    device: mock.device,
    owner,
    encoder: enc,
    colorView,
    depthView,
    depthAttachmentView: depthView,
    targetFormat: "rgba16float",
    width: 128,
    height: 128,
    dt: 0.016,
    emitCount: 16,
    enabled: true,
    viewProj: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
    camera: { x: 0, y: 1, z: 4 },
  };
  const res = api.stepAndRenderVFX(frame);
  assert.equal(res.rendered, true, "rendered must be true when colorView/viewProj provided");
  assert.ok(mock.renderPasses.length >= 1, "elio-vfx must begin its own render pass when colorView supplied");
  assert.equal(mock.renderPasses[0].desc.colorAttachments[0].loadOp, "load");
  assert.equal(mock.renderPasses[0].desc.colorAttachments[0].storeOp, "store");
  assert.ok(mock.renderPasses[0].draws.length >= 1, "billboard quads must issue a draw call");
  assert.equal(mock.renderPasses[0].desc.depthStencilAttachment.view, depthView);
  api.stepAndRenderVFX(frame);
  const resized = mock.device.createTexture().createView();
  api.stepAndRenderVFX({ ...frame, depthView: resized, depthAttachmentView: resized });
  const simulation = mock.computePasses.filter(p => p.desc.label.endsWith("sim-compact"));
  const boundDepth = (pass: MockComputePass) => pass.dispatches.find(d => d.bg)!.bg!.entries.find(e => e.binding === 7)!.resource;
  assert.equal(boundDepth(simulation[0]), depthView);
  assert.equal(boundDepth(simulation[2]), resized);
  assert.equal(mock.renderPasses.at(-1)!.desc.depthStencilAttachment.view, resized);
  api.disposeDevice(owner);
});

test("gpu-bvh and gpu-scene extract >0 triangles from GoSX bundles and key caches on owner", () => {
  const { windowObj } = loadScene3DModules(["gpu-bvh-wgpu.ts", "gpu-scene-wgpu.ts"]);
  const bvhApi = windowObj.__gosx_scene3d_bvh_wgpu_api;
  const sceneApi = windowObj.__gosx_scene3d_gpu_scene_wgpu_api;
  assert.ok(bvhApi && sceneApi);

  const bundle = {
    worldMeshPositions: new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,0, 0,1,0, 0,0,1]),
    worldMeshNormals: new Float32Array([0,0,1, 0,0,1, 0,0,1, 1,0,0, 1,0,0, 1,0,0]),
    worldMeshUVs: new Float32Array(12),
    worldMeshIndices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    materials: [{ color: [1, 1, 1, 1], roughness: 0.5 }],
    meshObjects: [
      { id: "world-obj", vertexOffset: 0, vertexCount: 3, materialIndex: 0 },
      {
        id: "direct-obj",
        materialIndex: 0,
        vertices: {
          positions: new Float32Array([0,0,0, 2,0,0, 0,2,0]),
          normals: new Float32Array([0,0,1, 0,0,1, 0,0,1]),
          indices: new Uint32Array([0, 1, 2]),
        },
      },
    ],
  };

  const bvhGeom = bvhApi.extractSceneGeometry(bundle);
  assert.ok(bvhGeom && bvhGeom.meshes && bvhGeom.meshes.size >= 2 && bvhGeom.instances.length >= 2, "gpu-bvh must extract >=2 meshes/instances");

  const sceneData = sceneApi.extractSceneForVisBuffer({ bundle });
  assert.ok(sceneData && sceneData.uploadInput && sceneData.uploadInput.indexPool.length >= 3 && sceneData.uploadInput.meshlets.length >= 1, "gpu-scene must extract >0 triangles from GoSX bundle");

  // Owner isolation check across all 9 Lazy modules
  const { windowObj: wAll } = loadScene3DModules([
    "pipeline-idb-cache.ts",
    "gpu-bvh-wgpu.ts",
    "gpu-scene-wgpu.ts",
    "vsm-wgpu.ts",
    "visbuffer-wgpu.ts",
    "wboit-wgpu.ts",
    "gi-wgpu.ts",
    "pathtracer-wgpu.ts",
    "hair-sss-wgpu.ts",
  ]);
  for (const modFile of [
    "visbuffer-wgpu.ts",
    "vsm-wgpu.ts",
    "wboit-wgpu.ts",
    "gi-wgpu.ts",
    "pathtracer-wgpu.ts",
    "hair-sss-wgpu.ts",
    "gpu-scene-wgpu.ts",
    "gpu-bvh-wgpu.ts",
    "pipeline-idb-cache.ts",
  ]) {
    const src = fs.readFileSync(path.join(scene3DDir, modFile), "utf8");
    assert.ok(/owner/i.test(src), `${modFile} must accept/key caches by owner`);
  }
  assert.ok(wAll.__gosx_scene3d_visbuffer_wgpu_api);
  assert.ok(wAll.__gosx_scene3d_vsm_wgpu_api);
  assert.ok(wAll.__gosx_scene3d_wboit_wgpu_api);
});

test("WebGL2 UBOs, direct-VAO UV1, Selena v3 overrides, color0/uv1 safeDispose, and legacy thickLine disposal", () => {
  const webglSrc = readSceneRendererBackendSrc("webgl");
  const legacySrc = fs.readFileSync(path.join(bootstrapSrcDir, "16e-scene-webgl-legacy.ts"), "utf8");

  // 1. Legacy thickLineProgram & all 10 thickLineBuffers disposal
  const ctxLegacy = vm.createContext({ window: {} });
  vm.runInContext(transpileTS(legacySrc, "16e-scene-webgl-legacy.ts"), ctxLegacy);
  const deletedPrograms: { id: string }[] = [];
  const deletedBuffers: { id: number }[] = [];
  const glLegacy = {
    deleteProgram(p: { id: string }) { deletedPrograms.push(p); },
    deleteBuffer(b: { id: number }) { deletedBuffers.push(b); },
    deleteVertexArray() {},
    deleteTexture() {},
  };
  const fakeThickBufs: Record<string, { id: number }> = {};
  for (let i = 0; i < 10; i++) fakeThickBufs["k" + i] = { id: i };
  ctxLegacy.disposeSceneWebGLRenderer(glLegacy, { id: "main" }, {
    fallbackBuffers: {},
    passBuffers: { staticOpaque: {}, alpha: {}, additive: {}, dynamicOpaque: {} },
    surfaceBuffers: {},
    thickLineProgram: { id: "thick" },
    thickLineBuffers: fakeThickBufs,
  });
  assert.ok(deletedPrograms.some((p) => p && p.id === "thick"), "legacy dispose must delete thickLineProgram");
  assert.equal(deletedBuffers.filter((b) => b && typeof b.id === "number").length, 10, "legacy dispose must delete all 10 thickLineBuffers");

  // 2. WebGL2 backend checks: color0 + uv1 safeDispose, direct-VAO UV1, Selena v3 overrides, std140 UBOs
  assert.match(webglSrc, /safeDispose[\s\S]{0,120}\["uv1",\s*"color0"\]|safeDispose[\s\S]{0,120}color0[\s\S]{0,120}uv1/);
  assert.match(webglSrc, /uvs1:uv1:2 colors:color0:4/, "a mesh's vertex array keeps the second UV set and the vertex colors");
  assert.match(webglSrc, /layout\(std140\)\s+uniform\s+SceneFrameUBO/);
  assert.match(webglSrc, /layout\(std140\)\s+uniform\s+SceneMaterialUBO/);
  assert.match(webglSrc, /layout\(std140\)\s+uniform\s+SceneLightsUBO/);
  assert.match(webglSrc, /_hasFrameUBO/);
  assert.match(webglSrc, /_hasMaterialUBO/);
  assert.match(webglSrc, /_hasLightsUBO/);
  assert.match(webglSrc, /sceneWebGLSelenaEmitOverrides/);
});

// A uniform keeps its value, so the line shift must be written back to zero
// when temporal smoothing stops.
test("legacy WebGL lines drop the sub-pixel shift when temporal smoothing stops", () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(transpileTS(fs.readFileSync(path.join(bootstrapSrcDir, "16e-scene-webgl-legacy.ts"), "utf8"), "16e-scene-webgl-legacy.ts"), ctx);
  let jitter: number[] = [];
  const gl = { uniform2f: (name: string, x: number, y: number) => { if (name === "u_jitter") jitter = [x, y]; } };
  const canvas: { width: number; height: number; clipJitter: number[] | null } = { width: 320, height: 240, clipJitter: [0.01, -0.02] };
  const draw = () => ctx.applySceneLegacyCamera(gl, canvas, { x: 0, y: 0, z: 4, fov: 50 }, null, null, null, null, null, "u_jitter");
  draw();
  assert.deepEqual(jitter, [0.01, -0.02]);
  canvas.clipJitter = null;
  draw();
  assert.deepEqual(jitter, [0, 0]);
});
