import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeVisBufferTileClassifiedPass,
  releaseVisBufferTileBuffers,
  SelenaVisBufferShaderRegistry,
  VISBUFFER_INDIRECT_DISPATCH_BYTES,
  VISBUFFER_TILE_SIZE,
  visBufferTileClassifyWGSL,
  visBufferTileDispatchArgsWGSL,
} from "../runtime/scene3d/visbuffer-tile-classify.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

interface RecordedPass {
  readonly label: string;
  readonly indirectOffsets: number[];
  readonly directDispatches: number[][];
  readonly pipelines: unknown[];
  readonly bindGroups: unknown[];
}

interface MockPass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y: number, z: number): void;
  dispatchWorkgroupsIndirect(buffer: unknown, offset: number): void;
  end(): void;
}

interface MockDevice {
  readonly queue: { writeBuffer(buffer: unknown, offset: number, data: Uint32Array): void };
  createBuffer(desc: Record<string, unknown>): Record<string, unknown>;
  createBindGroupLayout(desc: Record<string, unknown>): Record<string, unknown>;
  createPipelineLayout(desc: Record<string, unknown>): Record<string, unknown>;
  createShaderModule(desc: Record<string, unknown>): Record<string, unknown>;
  createComputePipeline(desc: Record<string, unknown>): Record<string, unknown>;
  createBindGroup(desc: Record<string, unknown>): Record<string, unknown>;
}

interface MockEncoder {
  beginComputePass(desc: { label: string }): MockPass;
}

function makeGPUHarness(): { device: MockDevice; encoder: MockEncoder; passes: RecordedPass[]; writes: Uint32Array[]; destroyed: number[] } {
  const passes: RecordedPass[] = [];
  const writes: Uint32Array[] = [];
  const destroyed: number[] = [];
  const device = checkGPUBindings({
    queue: { writeBuffer(_buffer: unknown, _offset: number, data: Uint32Array): void { writes.push(data.slice()); } },
    createBuffer(desc: Record<string, unknown>): Record<string, unknown> { return { ...desc, destroy(): void { destroyed.push(1); } }; },
    createBindGroupLayout(desc: Record<string, unknown>): Record<string, unknown> { return { ...desc }; },
    createPipelineLayout(desc: Record<string, unknown>): Record<string, unknown> { return { ...desc }; },
    createShaderModule(desc: Record<string, unknown>): Record<string, unknown> { return { ...desc }; },
    createComputePipeline(desc: Record<string, unknown>): Record<string, unknown> { return { ...desc }; },
    createBindGroup(desc: Record<string, unknown>): Record<string, unknown> { return { ...desc }; },
  });
  const encoder = {
    beginComputePass(desc: { label: string }) {
      const pass: RecordedPass = { label: desc.label, indirectOffsets: [], directDispatches: [], pipelines: [], bindGroups: [] };
      passes.push(pass);
      return {
        setPipeline(pipeline: unknown): void { pass.pipelines.push(pipeline); },
        setBindGroup(_index: number, bindGroup: unknown): void { pass.bindGroups.push(bindGroup); },
        dispatchWorkgroups(x: number, y: number, z: number): void { pass.directDispatches.push([x, y, z]); },
        dispatchWorkgroupsIndirect(_buffer: unknown, offset: number): void { pass.indirectOffsets.push(offset); },
        end(): void {},
      };
    },
  };
  return { device, encoder, passes, writes, destroyed };
}

const SCENE_STRUCTS = `struct GPUSceneViewUniforms { offsets: vec4u, };
struct GPUMeshletDesc { boundSphere: vec4f, conePacked: u32, vertexOffset: u32, indexOffset: u32, counts: u32, lodError: f32, parentError: f32, materialId: u32, level: u32, };`;

test("tile classification emits an 8x8 workgroup ballot and compacts per-material tile IDs", () => {
  assert.equal(VISBUFFER_TILE_SIZE, 8);
  const wgsl = visBufferTileClassifyWGSL(SCENE_STRUCTS);
  assert.match(wgsl, /@workgroup_size\(8, 8, 1\)/);
  assert.match(wgsl, /materialBallot: array<u32, 64>/);
  assert.match(wgsl, /workgroupBarrier\(\)/);
  assert.match(wgsl, /atomicAdd\(&materialCounts\[candidate\], 1u\)/);
  assert.match(wgsl, /tileEntryBase \+ lane \* 2u/);
  assert.match(wgsl, /materialId = meshlets\[instanceMeta\.x \+ localMeshlet\]\.materialId/);
});

test("dispatch-args shader writes indirect dispatch triples from compacted counts", () => {
  const wgsl = visBufferTileDispatchArgsWGSL();
  assert.match(wgsl, /var<storage, read_write> materialCounts: array<atomic<u32>>/);
  assert.match(wgsl, /atomicLoad\(&materialCounts\[materialId\]\)/);
  // One row as long as a device takes it, because shaders from outside read the
  // place in the list from the first number alone.
  assert.match(wgsl, /rows = select\(1u, \(count \+ 255u\) \/ 256u, count > 65535u\)/);
  assert.match(wgsl, /dispatchArgs\[base\] = select\(count, 256u, rows > 1u\)/);
  assert.match(wgsl, /dispatchArgs\[base \+ 1u\] = rows/);
  assert.match(wgsl, /dispatchArgs\[base \+ 2u\] = 1u/);
  assert.match(wgsl, /materialOffset \+ copiedTiles/);
});

test("Selena VisBuffer registry validates coverage and dispatches material IDs indirectly", () => {
  const registry = new SelenaVisBufferShaderRegistry();
  const groups: number[] = [];
  const pass = {
    setPipeline(_pipeline: unknown): void {},
    setBindGroup(_index: number, bindGroup: unknown): void { groups.push(bindGroup as number); },
    dispatchWorkgroupsIndirect(_buffer: unknown, offset: number): void { groups.push(offset); },
  };
  registry.register({ materialId: 1, pipeline: "shader-1", createBindGroup: () => 101 });
  registry.register({ materialId: 0, pipeline: "shader-0", createBindGroup: () => 100 });
  registry.register({ materialId: 4, pipeline: "shader-4", createBindGroup: () => 104 });
  assert.equal(registry.hasEveryMaterial(2), true);
  assert.equal(registry.hasEveryMaterial(3), false);
  assert.deepEqual(registry.entries().map((shader) => shader.materialId), [0, 1, 4]);
  assert.equal(registry.dispatch(pass, {
    viewUniforms: {}, visTexture: {}, meshlets: {}, instancesMaterials: {}, materialCounts: {}, materialTiles: {},
    dispatchArgs: "args", width: 8, height: 8, materialCount: 2, tilesPerMaterial: 1,
  }), 2);
  assert.deepEqual(groups, [100, 0, 101, VISBUFFER_INDIRECT_DISPATCH_BYTES]);
  assert.equal(registry.unregister(1), true);
  assert.equal(registry.hasEveryMaterial(2), false);
  assert.throws(() => registry.register({ materialId: -1, pipeline: "bad", createBindGroup: () => ({}) }), RangeError);
});

test("classified pass encodes classification, indirect args, and all registered material passes", () => {
  const { device, encoder, passes, writes, destroyed } = makeGPUHarness();
  const registry = new SelenaVisBufferShaderRegistry();
  registry.register({ materialId: 0, pipeline: "mat-0", createBindGroup: (resources) => resources.materialTiles });
  registry.register({ materialId: 1, pipeline: "mat-1", createBindGroup: (resources) => resources.materialCounts });
  const result = encodeVisBufferTileClassifiedPass({
    device,
    encoder,
    sceneStructsWGSL: SCENE_STRUCTS,
    registry,
    viewUniforms: "view",
    visTexture: "vis",
    meshlets: "meshlets",
    instancesMaterials: "instances",
    width: 17,
    height: 9,
    materialCount: 2,
  });
  assert.deepEqual(result, { classifiedMaterials: 2, classifiedTiles: 6, indirectMaterialPasses: 2 });
  assert.equal(passes.length, 3);
  assert.deepEqual(passes[0]?.directDispatches, [[3, 2, 1]]);
  assert.deepEqual(passes[1]?.directDispatches, [[1, 1, 1]]);
  assert.deepEqual(passes[2]?.indirectOffsets, [0, VISBUFFER_INDIRECT_DISPATCH_BYTES]);
  assert.equal(writes.length, 3);
  assert.deepEqual(Array.from(writes[0] ?? []), [17, 9, 2, 6]);
  assert.equal(releaseVisBufferTileBuffers(device), true);
  assert.equal(releaseVisBufferTileBuffers(device), false);
  assert.equal(destroyed.length, 4);
});

