// Loads the visibility buffer modules against a counting fake WebGPU device.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const ts = require(path.join(ROOT, "client/runtime/node_modules/typescript"));

// The view is a fake texture's, or the name that a test gives to a shadow map.
interface DepthTarget extends Omit<GPURenderPassDepthStencilAttachment, "view"> { view: object | string }

export function loadVisBuffer(files = ["gpu-scene-wgpu.ts", "sw-raster-wgpu.mts", "visbuffer-wgpu.ts"]) {
  const calls = {
    bufferWrites: [] as Array<{ label: string; offset: number; data: Uint8Array }>,
    buffers: [] as any[],
    textures: [] as any[],
    passes: [] as string[],
    draws: [] as string[],
    depthTargets: [] as DepthTarget[],
    // What the cluster walk notes for each page in every frame.
    notes: [] as number[],
    clears: [] as Array<{ label: string; offset: number; size: number }>,
  };
  const object = (desc: any = {}) => ({ desc, getBindGroupLayout: () => ({}) });
  const device = checkGPUBindings({
    limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBuffersInVertexStage: 8 },
    features: new Set<string>(),
    queue: {
      writeBuffer(buf: any, offset: number, data: any, dataOffset = 0, size?: number) {
        const unit = data.BYTES_PER_ELEMENT || 1;
        const bytes = new Uint8Array(data.buffer || data, (data.byteOffset || 0) + dataOffset * unit,
          size === undefined ? data.byteLength - dataOffset * unit : size * unit);
        calls.bufferWrites.push({ label: buf.desc.label, offset, data: bytes.slice() });
      },
      writeTexture() {},
      submit() {},
    },
    createShaderModule: object,
    createBindGroupLayout: object,
    createPipelineLayout: object,
    createBindGroup: object,
    createSampler: object,
    createRenderPipeline: object,
    createComputePipeline: object,
    createBuffer(desc: any) {
      const buffer = { desc, size: desc.size, label: desc.label, destroyed: false, destroy() { this.destroyed = true; },
        async mapAsync() {}, unmap() {},
        getMappedRange: () => Uint32Array.from({ length: desc.size / 4 }, (_, i) => calls.notes[i] || 0).buffer };
      calls.buffers.push(buffer);
      return buffer;
    },
    createTexture(desc: any) {
      const size = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1];
      const texture = { desc, destroyed: false, bytes: size[0] * (size[1] ?? 1) * (size[2] ?? 1) * (/16float|32uint/.test(desc.format) ? 8 : 4),
        createView: () => ({ desc }), destroy() { this.destroyed = true; } };
      calls.textures.push(texture);
      return texture;
    },
  }) as any;

  const clearBuffer = ({ label }: any, offset = 0, size = 0) => { calls.clears.push({ label, offset, size }); };

  const context: any = {
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1 },
    AbortController,
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    console,
  };
  context.window = context;
  vm.createContext(context);
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d", file), "utf8").replace(/^import .*$|^export /gm, "");
    vm.runInContext(ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText, context, { filename: file });
  }
  if (files.includes("cluster-residency-wgpu.mts")) {
    device.createCommandEncoder = () => ({ copyBufferToBuffer() {}, clearBuffer, finish: () => ({}) });
  }
  if (files.includes("cluster-hierarchy-wgpu.mts")) {
    vm.runInContext("Object.assign(window.__gosx_scene3d_gpu_scene_wgpu_api, { ClusterHierarchy, ClusterPages, HierarchyReader, rangeReader, hierarchyWalkWGSL });", context);
  }
  if (files.includes("cluster-shadows-wgpu.mts")) {
    vm.runInContext("Object.assign(window.__gosx_scene3d_gpu_scene_wgpu_api, { ClusterShadows, copyBounds, lightEye });", context);
  }
  if (files.includes("cluster-shadow-pages-wgpu.mts")) {
    vm.runInContext("Object.assign(window.__gosx_scene3d_gpu_scene_wgpu_api, { ShadowPages, tileMatrix });", context);
  }
  if (files.includes("vsm-casters-wgpu.mts")) {
    vm.runInContext("Object.assign(window.__gosx_scene3d_vsm_wgpu_api, { ShadowCasters, steadyBounds });", context);
  }
  if (files.includes("cluster-material-wgpu.mts")) {
    vm.runInContext("Object.assign(window.__gosx_scene3d_gpu_scene_wgpu_api, { MapShading, mapSnippets, materialMaps });", context);
  }
  if (files.includes("sw-raster-wgpu.mts")) {
    vm.runInContext("window.__gosx_scene3d_sw_raster_wgpu_api = { createSWRasterWGPUController, generateSWRasterWGSL };", context);
  }

  const computePass = () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} });
  const encoder = {
    clearBuffer,
    beginComputePass(desc: any) { calls.passes.push(desc.label); return computePass(); },
    beginRenderPass(desc: any) {
      calls.passes.push(desc.label);
      calls.depthTargets.push(desc.depthStencilAttachment);
      return {
        setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, setViewport() {}, setScissorRect() {}, end() {},
        draw() { calls.draws.push("draw"); }, drawIndirect() { calls.draws.push("drawIndirect"); },
        drawIndexedIndirect() { calls.draws.push("drawIndexedIndirect"); },
      };
    },
  };
  const api = context.__gosx_scene3d_visbuffer_wgpu_api;
  const owner = {};
  return {
    calls,
    device,
    context,
    gpuScene: context.__gosx_scene3d_gpu_scene_wgpu_api,
    liveTextureBytes: () => calls.textures.reduce((sum, t) => sum + (t.destroyed ? 0 : t.bytes), 0),
    liveBufferBytes: () => calls.buffers.reduce((sum, b) => sum + (b.destroyed ? 0 : b.size), 0),
    render(bundle: any, options: any = {}, extra: any = {}) {
      calls.passes.length = 0;
      calls.draws.length = 0;
      calls.depthTargets.length = 0;
      return api.renderVisBufferFrame({
        owner, device, encoder, bundle, options, width: 320, height: 180,
        viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0.5, 1], eye: [0, 0, 5], ...extra,
      });
    },
  };
}

// gridBundle is one indexed mesh of cells x cells quads across clip space, in
// fresh typed arrays on every call.
export function gridBundle(cells: number) {
  const side = cells + 1;
  const positions = new Float32Array(side * side * 3);
  const normals = new Float32Array(side * side * 3);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = (y * side + x) * 3;
      positions[i] = (x / cells) * 1.6 - 0.8;
      positions[i + 1] = (y / cells) * 1.6 - 0.8;
      normals[i + 2] = 1;
    }
  }
  const indices = new Uint32Array(cells * cells * 6);
  for (let y = 0, at = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      const a = y * side + x, b = a + 1, c = a + side, d = c + 1;
      indices.set([a, b, c, b, d, c], at);
      at += 6;
    }
  }
  return {
    worldMeshPositions: positions,
    worldMeshNormals: normals,
    worldMeshIndices: indices,
    materials: [{ color: "#808080", roughness: 0.5 }],
    meshObjects: [{ id: "grid", vertexOffset: 0, vertexCount: side * side, indexOffset: 0, indexCount: indices.length, materialIndex: 0 }],
    lights: [],
    environment: {},
  };
}
