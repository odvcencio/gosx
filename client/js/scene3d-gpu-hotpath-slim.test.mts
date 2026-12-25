import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
type AnyRecord = Record<string, any>;

function loadSceneScript(relativePath: string, extra: AnyRecord = {}): AnyRecord {
  const context = vm.createContext(extra) as AnyRecord;
  context.window = context;
  context.globalThis = context;
  const source = fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
  vm.runInContext(stripTypeScriptTypes(source, { mode: "strip" }), context, { filename: relativePath });
  return context;
}

const vsmContext = loadSceneScript("client/runtime/scene3d/vsm-wgpu.ts");
const vsmAPI: AnyRecord = vsmContext.__gosx_scene3d_vsm_wgpu_api;
const volContext = loadSceneScript("client/runtime/scene3d/volumetrics-wgpu.ts");
const volAPI: AnyRecord = volContext.__gosx_scene3d_volumetrics_wgpu_api;
const renderGraphContext = loadSceneScript("client/runtime/scene3d/rendergraph-wgpu.ts");
const renderGraphAPI: AnyRecord = renderGraphContext.__gosx_scene3d_rendergraph_wgpu_api;

const identityMatrix = (): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

test("a virtual shadow map notices each change of a caster, and nothing else", async () => {
  const { ShadowCasters, hashNumbers } = await import("../runtime/scene3d/vsm-casters-wgpu.mts");
  const makeCaster = (): AnyRecord => ({
    id: "static-1", castShadow: true, geometryRevision: 2, vertexOffset: 4, vertexCount: 12, directVertices: true,
    bounds: { min: [-1, -2, -3], max: [1, 2, 3] }, modelMatrix: new Float32Array(identityMatrix()),
  });
  // How many boxes change from a frame with the usual caster to one with these.
  const changes = (meshObjects: AnyRecord[]): number => {
    const casters = new ShadowCasters();
    casters.update({ bundle: { meshObjects: [makeCaster()] }, instancedBounds: () => null });
    return casters.update({ bundle: { meshObjects }, instancedBounds: () => null })!.length;
  };
  assert.equal(changes([makeCaster()]), 0);
  assert.equal(changes([{ id: "receiver", bounds: makeCaster().bounds }, makeCaster()]), 0);
  const changedId = makeCaster(); changedId.id = "static-2";
  assert.equal(changes([changedId]), 2);
  const changedBounds = makeCaster(); changedBounds.bounds.min[1] = -2.5;
  assert.equal(changes([changedBounds]), 2);
  const changedMatrix = makeCaster(); changedMatrix.modelMatrix[12] = 0.25;
  assert.equal(changes([changedMatrix]), 2);
  for (const name of ["geometryRevision", "vertexOffset", "vertexCount"]) {
    const other = makeCaster(); other[name]++;
    assert.equal(changes([other]), 2, name);
  }
  assert.equal(changes([makeCaster(), makeCaster()]), 1);
  const noShadow = makeCaster(); noShadow.castShadow = false;
  assert.equal(changes([noShadow]), 1);
  // Round numbers and mirrored places differ only in the top bits of a float.
  const steps = Array.from({ length: 21 }, (_, i) => i - 10);
  for (const list of [(values: number[]) => Float32Array.from(values), (values: number[]) => values]) {
    const places = new Set<number>();
    for (const x of steps) for (const y of steps) for (const z of steps) places.add(hashNumbers(2166136261, list([...identityMatrix().slice(0, 12), x, y, z, 1])));
    assert.equal(places.size, 21 ** 3);
  }
});

function expectedVisibleRequests(lights: AnyRecord[], capacity: number, axis: number): AnyRecord[] {
  const candidates: AnyRecord[] = [];
  let order = 0;
  for (const light of lights) {
    let minX = 0, minY = 0, maxX = axis - 1, maxY = axis - 1;
    const width = maxX - minX + 1, height = maxY - minY + 1;
    if (capacity > 0 && width > 0 && height > 0 && width * height > 4 * capacity) {
      const scale = Math.sqrt((4 * capacity) / (width * height));
      const newWidth = Math.max(1, Math.floor(width * scale)), newHeight = Math.max(1, Math.floor(height * scale));
      const centerX = (minX + maxX) / 2, centerY = (minY + maxY) / 2;
      minX = Math.max(0, Math.round(centerX - newWidth / 2)); maxX = Math.min(axis - 1, minX + newWidth - 1);
      minY = Math.max(0, Math.round(centerY - newHeight / 2)); maxY = Math.min(axis - 1, minY + newHeight - 1);
    }
    const directional = light.kind !== "spot" && light.kind !== "point";
    const level = light.mipLevel || 0;
    const spanX = Math.max(1, maxX - minX + 1), spanY = Math.max(1, maxY - minY + 1);
    const coverage = Math.min(1, 1 / Math.max(1, Math.sqrt(spanX * spanY)));
    for (let vy = minY; vy <= maxY; vy++) for (let vx = minX; vx <= maxX; vx++) {
      const distance = Math.hypot((vx - (minX + maxX) / 2) / spanX, (vy - (minY + maxY) / 2) / spanY);
      const screenCoverage = Math.max(0.05, Math.min(1, coverage * (1 - Math.min(0.85, distance))));
      const priority = vsmAPI.computeVSMPagePriority({ screenCoverage, distance, clipmapLevel: level, isDirectional: directional, lastUsedFrame: 0, currentFrame: 0 });
      candidates.push({ lightId: light.lightId, mip: light.mipLevel, vx, vy, distance, screenCoverage, clipmapLevel: level, isDirectional: directional, priority, order: order++ });
    }
  }
  return candidates.sort((a: AnyRecord, b: AnyRecord) => (b.priority - a.priority) || (a.distance - b.distance) || (a.order - b.order))
    .slice(0, capacity).map(({ order: _order, ...request }: AnyRecord) => request);
}

test("VSM visible-page bounded heap preserves the old priority and stable tie ordering", () => {
  const identity = identityMatrix();
  const lights: AnyRecord[] = [
    { lightId: 7, kind: "directional", mipLevel: 0, viewProj: identity },
    { lightId: 9, kind: "directional", mipLevel: 0, viewProj: identity },
    { lightId: 3, kind: "spot", mipLevel: 1, viewProj: identity },
  ];
  const bounds = { min: [-1, -1, 0], max: [1, 1, 1] };
  const stats = { virtualPagesPerAxis: 8, totalPhysicalPages: 5 };
  const actual = vsmAPI.visiblePageRequests(identity, bounds, lights, stats);
  assert.equal(actual.length, stats.totalPhysicalPages);
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expectedVisibleRequests(lights, stats.totalPhysicalPages, stats.virtualPagesPerAxis));
  const repeated = vsmAPI.visiblePageRequests(identity, bounds, lights, stats);
  assert.deepEqual(JSON.parse(JSON.stringify(repeated)), JSON.parse(JSON.stringify(actual)));
});

test("volumetric grid budget reserves a fifth RGBA16F volume when denoising is enabled", () => {
  const maximum = { gridWidth: 512, gridHeight: 256, gridDepth: 256 };
  const plainGrid: number[] = volAPI.volNormalizeGrid(maximum, { limits: { maxTextureDimension3D: 512 } });
  const denoisedGrid: number[] = volAPI.volNormalizeGrid({ ...maximum, denoise: true }, { limits: { maxTextureDimension3D: 512 } });
  const plainBytes = plainGrid[0]! * plainGrid[1]! * plainGrid[2]! * 8 * 4;
  const denoisedBytes = denoisedGrid[0]! * denoisedGrid[1]! * denoisedGrid[2]! * 8 * 5;
  assert.ok(plainBytes <= 128 * 1024 * 1024);
  assert.ok(denoisedBytes <= 128 * 1024 * 1024);
  assert.ok(denoisedGrid[0]! * denoisedGrid[1]! * denoisedGrid[2]! < plainGrid[0]! * plainGrid[1]! * plainGrid[2]!);
  assert.deepEqual(volAPI.volNormalizeGrid({ ...maximum, denoise: { enabled: false } }, { limits: { maxTextureDimension3D: 512 } }), plainGrid);
});

test("aerial perspective descriptors own an exact matrix snapshot", () => {
  const source = new Float32Array(identityMatrix());
  const descriptor: AnyRecord = volAPI.volCreateAerialPerspectiveLUTDescriptor({}, [8, 4, 2], {}, { invViewProj: source }, 1);
  source[0] = 99;
  assert.equal(descriptor.invViewProj[0], 1);
  const later: AnyRecord = volAPI.volCreateAerialPerspectiveLUTDescriptor({}, [8, 4, 2], {}, { invViewProj: source }, 2);
  later.invViewProj[1] = 77;
  assert.equal(descriptor.invViewProj[1], 0);
  assert.notEqual(descriptor.invViewProj, later.invViewProj);
});

function loadSplatPassScript(): AnyRecord {
  const globals: AnyRecord = {
    GPUBufferUsage: { STORAGE: 128, COPY_DST: 8, UNIFORM: 64, COPY_SRC: 4, MAP_READ: 1 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    selectSplatWGSL: () => "", cullSplatSortKeysWGSL: () => "",
    SPLAT_SORT_KEYS_WGSL: "", SPLAT_STREAM_KEYS_WGSL: "", SPLAT_SORT_KEYS_F16_WGSL: "", SPLAT_STREAM_KEYS_F16_WGSL: "",
    SPLAT_BITONIC_SORT_WGSL: "", SPLAT_RADIX_SORT_WGSL: "", SPLAT_RADIX_STAGES: [], SPLAT_RADIX_TILE: 4096,
    checkedSplatRange: () => true,
    packSplatRecords: (out: Float32Array) => out.fill(0),
  };
  const context = vm.createContext(globals) as AnyRecord;
  context.window = context; context.globalThis = context;
  const raw = fs.readFileSync(path.join(repoRoot, "client/runtime/scene3d/splat-wgpu.ts"), "utf8")
    .replace(/^import[\s\S]*?;\s*/gm, "")
    .replace(/^export type \{[^\n]*\};?\s*$/gm, "")
    .replace(/^export /gm, "");
  const source = stripTypeScriptTypes(raw, { mode: "strip" }) + "\nglobalThis.__createWebGPUSplatPass = createWebGPUSplatPass;";
  vm.runInContext(source, context, { filename: "splat-wgpu.ts" });
  return context;
}

test("splat synchronous cull telemetry reuses typed buffers and snapshots caller matrices", () => {
  const context = loadSplatPassScript();
  const observed: AnyRecord[] = [];
  context.computeCullTelemetry = (_cloud: AnyRecord, viewProj: Float64Array, view: Float64Array, focal: Float64Array, viewport: Float64Array) => {
    observed.push({ viewProj, view, focal, viewport, viewProj0: viewProj[0], view0: view[0], focal0: focal[0], viewport0: viewport[0] });
    return { visible: 1, culled: 0, total: 1 };
  };
  const device: AnyRecord = checkGPUBindings({
    features: { has: () => false }, limits: { maxStorageBufferBindingSize: 1024 * 1024, maxBufferSize: 1024 * 1024 },
    queue: { writeBuffer: () => {} },
    createBuffer: (descriptor: AnyRecord) => ({ descriptor, destroy: () => {} }),
    createBindGroupLayout: (descriptor: AnyRecord) => descriptor,
    createShaderModule: (descriptor: AnyRecord) => descriptor,
    createPipelineLayout: (descriptor: AnyRecord) => descriptor,
    createComputePipeline: (descriptor: AnyRecord) => descriptor,
    createRenderPipeline: (descriptor: AnyRecord) => descriptor,
    createBindGroup: (descriptor: AnyRecord) => descriptor,
  });
  const cloud: AnyRecord = {
    count: 1, positions: new Float32Array([0, 0, -2]), scales: new Float32Array([0.1, 0.1, 0.1]),
    rotations: new Float32Array([0, 0, 0, 1]), colors: new Uint8Array([255, 255, 255, 255]), shRest: null, shBands: 0,
  };
  const pass = context.__createWebGPUSplatPass(device, "rgba16float", cloud);
  const encoder: AnyRecord = {
    clearBuffer: () => {},
    beginComputePass: () => ({ setPipeline: () => {}, setBindGroup: () => {}, dispatchWorkgroups: () => {}, end: () => {} }),
  };
  const camera: AnyRecord = { focal: new Float32Array([20, 30]), viewport: new Float32Array([800, 600]) };
  const sourceViewProj = new Float32Array(identityMatrix());
  const sourceView = new Float32Array(identityMatrix());
  pass.prepareFrame(encoder, camera, sourceViewProj, sourceView, 1);
  sourceViewProj[0] = 91; sourceView[0] = 92;
  pass.getCullStats({ synchronous: true });
  const first = observed[0]!;
  assert.equal(first.viewProj0, 1);
  assert.equal(first.view0, 1);
  const nextViewProj = new Float32Array(identityMatrix()); nextViewProj[0] = 2;
  const nextView = new Float32Array(identityMatrix()); nextView[0] = 3;
  pass.prepareFrame(encoder, camera, nextViewProj, nextView, 1);
  pass.getCullStats({ synchronous: true });
  const second = observed[1]!;
  assert.equal(second.viewProj, first.viewProj);
  assert.equal(second.view, first.view);
  assert.equal(second.focal, first.focal);
  assert.equal(second.viewport, first.viewport);
  assert.equal(second.viewProj0, 2);
  assert.equal(second.view0, 3);
  assert.equal(second.focal0, 20);
  assert.equal(second.viewport0, 800);
});

test("rendergraph reuses per-pass attachment scaffolding without sharing across passes", () => {
  const plan = renderGraphAPI.compile({
    targets: [
      { name: "color-a", kind: "color", format: "rgba8unorm", width: 8, height: 8, usage: ["render-attachment"], clearColor: [0.1, 0.2, 0.3, 1] },
      { name: "color-b", kind: "color", format: "rgba8unorm", width: 8, height: 8, usage: ["render-attachment"], clearColor: [0.4, 0.5, 0.6, 1] },
    ],
    passes: [
      { name: "draw-a", kind: "render", edges: [{ target: "color-a", access: "write" }] },
      { name: "draw-b", kind: "render", edges: [{ target: "color-b", access: "write" }] },
    ],
    outputs: ["color-a", "color-b"],
  });
  const device: AnyRecord = {
    createTexture: (descriptor: AnyRecord) => ({ descriptor, createView: () => ({ descriptor }) }),
  };
  const executor = renderGraphAPI.createExecutor(device, plan);
  const descriptors: AnyRecord[] = [];
  const encoder: AnyRecord = {
    beginRenderPass: (descriptor: AnyRecord) => {
      descriptors.push(descriptor);
      return { end: () => {} };
    },
  };
  executor.execute(encoder, { handlers: { "draw-a": () => {}, "draw-b": () => {} } });
  const firstA = descriptors[0]!;
  const firstB = descriptors[1]!;
  assert.notEqual(firstA, firstB);
  assert.notEqual(firstA.colorAttachments, firstB.colorAttachments);
  executor.execute(encoder, { handlers: { "draw-a": () => {}, "draw-b": () => {} } });
  assert.equal(descriptors[2], firstA);
  assert.equal(descriptors[3], firstB);
  assert.equal(descriptors[2]!.colorAttachments, firstA.colorAttachments);
  assert.equal(descriptors[3]!.colorAttachments, firstB.colorAttachments);
  executor.dispose();
});
