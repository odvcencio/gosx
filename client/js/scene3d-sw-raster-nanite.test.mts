import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const require = createRequire(import.meta.url);

interface TypeScriptAPI {
  ScriptTarget: { ES2022: number };
  ModuleKind: { None: number; CommonJS: number };
  transpileModule(source: string, options: { compilerOptions: { target: number; module: number } }): { outputText: string };
}

interface FakeBuffer {
  destroyed: boolean;
  destroy(): void;
}

interface ShaderModule {
  code: string;
}

interface Pipeline {
  getBindGroupLayout(index: number): object;
}

interface Device {
  features?: ReadonlySet<string>;
  queue: { writeBuffer(buffer: { destroy?: () => void }, offset: number, data: Uint32Array): void };
  createShaderModule(descriptor: { code: string; label?: string }): ShaderModule;
  createComputePipeline(descriptor: {
    layout: "auto";
    compute: { module: unknown; entryPoint: string };
    label?: string;
  }): Pipeline;
  createBuffer(descriptor: { label: string; size: number; usage: number }): FakeBuffer;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: { destroy?: () => void } } }>;
  }): object;
}

interface ComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroupsIndirect(buffer: FakeBuffer, offset: number): void;
}

interface RasterController {
  shader: string;
  pipeline: unknown;
  indirectArgsBuffer: FakeBuffer;
  updateTriangleCount(count: number): void;
  dispatch(pass: ComputePass, indirectBuffer?: FakeBuffer): void;
  destroy(): void;
}

interface RasterModule {
  generateSWRasterWGSL(options?: { subgroups?: boolean; f16?: boolean }): string;
  WGSL_SW_RASTER_SCALAR: string;
  WGSL_SW_RASTER_SUBGROUPS: string;
  WGSL_SW_RASTER_F16: string;
  WGSL_SW_RASTER_SUBGROUPS_F16: string;
  createSWRasterWGPUController(device: Device, options: {
    triangleBuffer: FakeBuffer;
    depthBuffer: FakeBuffer;
    visBuffer: FakeBuffer;
    indirectArgsBuffer: FakeBuffer;
    width: number;
    height: number;
    triangleCount: number;
    enableSubgroups?: boolean;
    enableF16?: boolean;
  }): RasterController;
}

interface ClusterCandidate {
  screenExtentPx: number;
  triangleCount?: number;
}

interface ClusterPartition<T extends ClusterCandidate = ClusterCandidate> {
  hwClusters: T[];
  swClusters: T[];
  thresholdPx: number;
  swTriangleCount: number;
  indirectArgs: Uint32Array;
}

interface GPUSceneHost {
  partitionSurvivingClusters<T extends ClusterCandidate>(clusters: T[], thresholdPx?: number): ClusterPartition<T>;
  swIndirectArgsBuffer(): FakeBuffer | null;
  dispatchSWRaster(pass: ComputePass, controller: { dispatch(pass: ComputePass, indirectBuffer?: FakeBuffer): void }): boolean;
  stats(): Record<string, unknown>;
  dispose(): void;
}

interface SceneAPI {
  createGPUSceneHost(resources: { device: Device }): GPUSceneHost;
  partitionGPUSceneSurvivors<T extends ClusterCandidate>(clusters: T[], thresholdPx?: number): ClusterPartition<T>;
}

interface TestBuffer extends FakeBuffer {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
}

class MockBuffer implements TestBuffer {
  destroyed = false;
  readonly label: string;
  readonly size: number;
  readonly usage: number;

  constructor(label: string, size: number, usage: number) {
    this.label = label;
    this.size = size;
    this.usage = usage;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

function loadTypeScript(): TypeScriptAPI {
  const local = path.join(ROOT, "client/runtime/node_modules/typescript");
  return (fs.existsSync(local) ? require(local) : require("typescript")) as TypeScriptAPI;
}

const ts = loadTypeScript();

function loadRasterModule(): RasterModule {
  const source = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/sw-raster-wgpu.mts"), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(js, { exports, module: { exports } });
  return exports as unknown as RasterModule;
}

function loadSceneAPI(device: Device): SceneAPI {
  const source = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/gpu-scene-wgpu.ts"), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const window: Record<string, unknown> = {};
  const context = vm.createContext({
    window,
    GPUBufferUsage: { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40, INDIRECT: 0x100 },
  });
  vm.runInContext(js, context);
  return window.__gosx_scene3d_gpu_scene_wgpu_api as SceneAPI;
}

function mockDevice(features: ReadonlySet<string> = new Set()): {
  device: Device;
  buffers: MockBuffer[];
  writes: Array<{ buffer: FakeBuffer; offset: number; data: Uint32Array }>;
} {
  const buffers: MockBuffer[] = [];
  const writes: Array<{ buffer: { destroy?: () => void }; offset: number; data: Uint32Array }> = [];
  const device: Device = checkGPUBindings({
    features,
    queue: { writeBuffer: (buffer, offset, data) => writes.push({ buffer, offset, data: data.slice() }) },
    createShaderModule: descriptor => ({ code: descriptor.code }),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBuffer: descriptor => {
      const buffer = new MockBuffer(descriptor.label, descriptor.size, descriptor.usage);
      buffers.push(buffer);
      return buffer;
    },
    createBindGroup: () => ({}),
  });
  return { device, buffers, writes: writes as any };
}

test("SW raster WGSL exposes scalar, subgroup and f16 variants with atomic visibility writes", () => {
  const raster = loadRasterModule();
  assert.match(raster.WGSL_SW_RASTER_SCALAR, /fn edge\(/);
  assert.match(raster.WGSL_SW_RASTER_SCALAR, /for \(var y = minY/);
  // Depth first, then the triangle at that depth: WebGPU has no 64-bit atomics.
  assert.match(raster.WGSL_SW_RASTER_SCALAR, /atomicMax\(&depthBuffer\[pixelIndex\], depthKey\)/);
  assert.match(raster.WGSL_SW_RASTER_SCALAR, /atomicMax\(&visBuffer\[pixelIndex\], triIndex \+ 1u\)/);
  assert.match(raster.WGSL_SW_RASTER_SUBGROUPS, /enable subgroups;/);
  assert.match(raster.WGSL_SW_RASTER_F16, /enable f16;/);
  assert.match(raster.WGSL_SW_RASTER_SUBGROUPS_F16, /enable subgroups;\nenable f16;/);
  assert.doesNotMatch(raster.generateSWRasterWGSL(), /u64/);
});

test("GPUScene partitions surviving clusters at four pixels and prepares indirect SW dispatch", () => {
  const { device, writes, buffers } = mockDevice();
  const api = loadSceneAPI(device);
  const candidates: ClusterCandidate[] = [
    { screenExtentPx: 8, triangleCount: 3 },
    { screenExtentPx: 4, triangleCount: 65 },
    { screenExtentPx: 1, triangleCount: 64 },
  ];
  const direct = api.partitionGPUSceneSurvivors(candidates);
  assert.equal(direct.hwClusters.length, 1);
  assert.equal(direct.hwClusters[0]?.screenExtentPx, 8);
  assert.equal(direct.swClusters.length, 2);
  assert.equal(direct.swClusters[0]?.screenExtentPx, 4);
  assert.equal(direct.swClusters[1]?.screenExtentPx, 1);
  assert.deepEqual(Array.from(direct.indirectArgs), [3, 1, 1]);

  const host = api.createGPUSceneHost({ device });
  const split = host.partitionSurvivingClusters(candidates);
  const indirect = host.swIndirectArgsBuffer();
  assert.ok(indirect);
  assert.deepEqual(Array.from(writes.at(-1)?.data ?? []), [3, 1, 1]);
  assert.equal(split.swTriangleCount, 129);
  assert.equal(host.stats().swClusterDraws, 2);
  assert.equal(host.stats().hwClusterDraws, 1);
  const dispatches: FakeBuffer[] = [];
  const pass: ComputePass = {
    setPipeline: () => undefined,
    setBindGroup: () => undefined,
    dispatchWorkgroupsIndirect: buffer => dispatches.push(buffer),
  };
  assert.equal(host.dispatchSWRaster(pass, { dispatch: (_computePass, buffer) => { if (buffer) dispatches.push(buffer); } }), true);
  assert.equal(dispatches[0], indirect);
  host.dispose();
  assert.equal(indirect!.destroyed, true);
  assert.equal(buffers.length, 1);
});

test("SW raster controller falls back to scalar WGSL and dispatches indirectly", () => {
  const raster = loadRasterModule();
  const { device, writes, buffers } = mockDevice();
  const triangleBuffer = new MockBuffer("triangles", 256, 0x80);
  const visBuffer = new MockBuffer("visibility", 256, 0x80);
  const indirectArgsBuffer = new MockBuffer("indirect", 12, 0x100);
  const controller = raster.createSWRasterWGPUController(device, {
    triangleBuffer,
    depthBuffer: new MockBuffer("depth", 256, 0x80),
    visBuffer,
    indirectArgsBuffer,
    width: 16,
    height: 16,
    triangleCount: 8,
    enableSubgroups: true,
    enableF16: true,
  });
  assert.equal(controller.shader.includes("enable subgroups;"), false);
  assert.equal(controller.shader.includes("enable f16;"), false);
  assert.deepEqual(Array.from(writes[0]?.data ?? []), [16, 16, 8, 0]);
  controller.updateTriangleCount(5);
  assert.deepEqual(Array.from(writes[1]?.data ?? []), [16, 16, 5, 0]);
  const dispatched: FakeBuffer[] = [];
  const pass: ComputePass = {
    setPipeline: () => undefined,
    setBindGroup: () => undefined,
    dispatchWorkgroupsIndirect: (buffer, offset) => {
      assert.equal(offset, 0);
      dispatched.push(buffer);
    },
  };
  controller.dispatch(pass);
  // One depth pass and one triangle pass over the same list.
  assert.deepEqual(dispatched, [indirectArgsBuffer, indirectArgsBuffer]);
  controller.destroy();
  assert.equal(buffers[0]?.destroyed, true);
  controller.dispatch(pass);
  assert.equal(dispatched.length, 2);
});

test("optional SW raster features are enabled only when the device advertises them", () => {
  const raster = loadRasterModule();
  const { device } = mockDevice(new Set(["subgroups", "shader-f16"]));
  const controller = raster.createSWRasterWGPUController(device, {
    triangleBuffer: new MockBuffer("triangles", 256, 0x80),
    depthBuffer: new MockBuffer("depth", 256, 0x80),
    visBuffer: new MockBuffer("visibility", 256, 0x80),
    indirectArgsBuffer: new MockBuffer("indirect", 12, 0x100),
    width: 4,
    height: 4,
    triangleCount: 0,
    enableSubgroups: true,
    enableF16: true,
  });
  assert.match(controller.shader, /enable subgroups;/);
  assert.match(controller.shader, /enable f16;/);
  controller.destroy();
});
