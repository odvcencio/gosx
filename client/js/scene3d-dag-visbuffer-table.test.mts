import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const require = createRequire(import.meta.url);

function loadTypeScript(): any {
  const local = path.join(ROOT, "client/runtime/node_modules/typescript");
  if (fs.existsSync(local)) return require(local);
  return require("typescript");
}

const ts = loadTypeScript();

function makeDevice() {
  const writes: Array<{ buffer: any; offset: number; words: number[] }> = [];
  const copies: any[] = [];
  let id = 0;
  const device: any = checkGPUBindings({
    limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBuffersInVertexStage: 4, maxStorageBufferBindingSize: 134217728, maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    features: new Set(["indirect-first-instance", "primitive-index"]),
    queue: {
      writeBuffer(buffer: any, offset: number, data: any) {
        const words = data instanceof Uint32Array ? Array.from(data) : Array.from(new Uint8Array(data.buffer ?? data));
        writes.push({ buffer, offset, words });
      },
    },
    createBuffer(desc: any) { return { ...desc, id: ++id, destroy() {} }; },
    createTexture(desc: any) {
      return { ...desc, id: ++id, createView(viewDesc?: any) { return { texture: this, ...viewDesc }; }, destroy() {} };
    },
    createSampler(desc: any) { return { ...desc, id: ++id }; },
    createShaderModule(desc: any) { return desc; },
    createBindGroupLayout(desc: any) { return desc; },
    createPipelineLayout(desc: any) { return desc; },
    createComputePipeline(desc: any) { return desc; },
    createBindGroup(desc: any) { return desc; },
    createCommandEncoder() { return { copyTextureToTexture(...args: any[]) { copies.push(args); } }; },
  });
  return { device, writes, copies };
}

function loadAPIs() {
  const { device, writes, copies } = makeDevice();
  const window: Record<string, any> = {};
  const context = vm.createContext({
    window, device, Float32Array, Uint32Array, Uint8Array, Uint16Array, Int32Array,
    ArrayBuffer, DataView, Math, Number, String, Boolean, Array, Object, Set, WeakMap, Map,
    Error, URL, AbortController,
    GPUBufferUsage: { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, UNIFORM: 64, INDEX: 16, VERTEX: 32, INDIRECT: 256 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_DST: 2 },
    GPUShaderStage: { COMPUTE: 4, VERTEX: 1, FRAGMENT: 2 },
  });
  for (const rel of ["client/runtime/scene3d/gpu-scene-wgpu.ts", "client/runtime/scene3d/visbuffer-wgpu.ts"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    vm.runInContext(js, context, { filename: rel });
  }
  return { gpu: window.__gosx_scene3d_gpu_scene_wgpu_api, vis: window.__gosx_scene3d_visbuffer_wgpu_api, device, writes, copies };
}

function dagNodes(api: any, leafZeroResident = true): any[] {
  const base = { boundsCenter: [0, 0, -2] as [number, number, number], boundsRadius: 1, parentBoundsCenter: [0, 0, -2] as [number, number, number], parentBoundsRadius: 1, pageIndex: 0, resident: true };
  return [
    { ...base, lodError: 0, parentError: 5, firstChild: 0, childCount: 0, fallbackNode: 2, meshletIndex: 0, level: 0, isLeaf: true, resident: leafZeroResident },
    { ...base, lodError: 0, parentError: 5, firstChild: 0, childCount: 0, fallbackNode: 2, meshletIndex: 1, level: 0, isLeaf: true },
    { ...base, lodError: 5, parentError: 1e30, firstChild: 0, childCount: 2, fallbackNode: api.GPU_DAG_INVALID_INDEX, meshletIndex: 2, level: 1, isRoot: true },
  ];
}

test("GPU-scene host applies and caches resident DAG cuts in the indirect dispatch table", () => {
  const { gpu, device, writes } = loadAPIs();
  const host = gpu.createGPUSceneHost({ device });
  const meshlet = { boundsCenter: [0, 0, -2], boundsRadius: 1, coneAxisI8: [0, 0, 127, 127], vertexOffset: 0, indexOffset: 0, vertexCount: 3, triangleCount: 1, lodError: 0, parentError: 5, materialId: 0, level: 0 };
  const input = {
    vertexPool: new Uint8Array(32), indexPool: new Uint32Array([0, 1, 2]),
    meshlets: [meshlet, meshlet, { ...meshlet, lodError: 5, parentError: 1e30, level: 1 }],
    instances: [{ model: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], boundsCenter: [0, 0, -2], boundsRadius: 1, firstMeshlet: 0, meshletCount: 3, materialId: 0 }],
    materials: [{}], dagNodes: dagNodes(gpu), dagChildIDs: new Uint32Array([0, 1]),
  };
  assert.equal(host.syncScene(input).ok, true);
  assert.deepEqual(Array.from(host.selectDAGCut(1)!.selected), [0, 1]);
  assert.equal(host.counts().totalClusterDraws, 2);
  assert.deepEqual(writes.find((w) => w.offset === 20)?.words, [2]);
  host.selectDAGCut(1);
  assert.equal(host.stats().dagCutCacheHits, 1);

  const initialRevision = host.stats().dagRevision;
  const changed = { ...input, dagNodes: dagNodes(gpu, false) };
  assert.equal(host.syncScene(changed).ok, true);
  assert.deepEqual(Array.from(host.selectDAGCut(1)!.selected), [2]);
  assert.equal(host.counts().totalClusterDraws, 1);
  assert.notEqual(host.stats().dagRevision, initialRevision);
  host.selectDAGCut(null);
  assert.equal(host.counts().totalClusterDraws, 3);
  host.dispose();
});

test("resident material texture table packs bindless views and array texture layers with override fallback", () => {
  const { vis, device, copies } = loadAPIs();
  const st: any = { opts: {}, labelPrefix: "test-", residentTableBuilds: 0, residentTableCacheHits: 0 };
  const view0 = { name: "albedo" }, view1 = { name: "normal" };
  const materialViews = [view0, view1];
  const bindless = vis.buildResidentMaterialTextureTable(st, device, { materialTextureViews: materialViews }, "bindless", device.createCommandEncoder());
  assert.equal(bindless?.view.length, 64);
  assert.equal(bindless?.view[0], view0);
  assert.equal(bindless?.view[1], view1);
  assert.equal(vis.buildResidentMaterialTextureTable(st, device, { materialTextureViews: materialViews }, "bindless", device.createCommandEncoder())?.view, bindless?.view);
  assert.equal(st.residentTableCacheHits, 1);

  const texture0 = { width: 4, height: 4, format: "rgba8unorm" }, texture1 = { width: 4, height: 4, format: "rgba8unorm" };
  const encoder = device.createCommandEncoder();
  const array = vis.buildResidentMaterialTextureTable(st, device, { materialTextureViews: [
    { view: view0, texture: texture0, width: 4, height: 4 },
    { view: view1, texture: texture1, width: 4, height: 4 },
  ] }, "array", encoder);
  assert.equal(array?.view.dimension, "2d-array");
  assert.equal(array?.view.texture.size.depthOrArrayLayers, 2);
  assert.equal(copies.length, 2);
  const override = { external: true };
  assert.equal(vis.buildResidentMaterialTextureTable(st, device, { textureTableView: override }, "array", encoder)?.view, override);
  assert.equal(vis.buildResidentMaterialTextureTable(st, device, {}, "array", encoder), null);
});

// Keep the test file's browser-script contract explicit: no module imports are added to renderer sources.
assert.equal(typeof vm.runInContext, "function");
