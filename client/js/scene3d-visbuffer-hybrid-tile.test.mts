import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  SelenaVisBufferShaderRegistry,
  VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE,
  encodeVisBufferTileClassifiedPass,
  releaseVisBufferTileBuffers,
  visBufferTileClassifyWGSL,
  visBufferTileDispatchArgsWGSL,
} from "../runtime/scene3d/visbuffer-tile-classify.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";


test("tile classification uses parallel workgroup deduplication and a bounded compacted tile budget", () => {
  assert.equal(VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE, 8);
  const classifyWGSL = visBufferTileClassifyWGSL("struct GPUSceneViewUniforms { offsets: vec4u, }; struct GPUMeshletDesc { materialId: u32, };");
  assert.match(classifyWGSL, /@workgroup_size\(8, 8, 1\)/);
  assert.match(classifyWGSL, /var<workgroup> uniqueMaterialIds: array<u32, 64>/);
  assert.match(classifyWGSL, /var<workgroup> uniqueMaterialCount: atomic<u32>/);
  assert.match(classifyWGSL, /atomicAdd\(&uniqueMaterialCount, 1u\)/);
  assert.match(classifyWGSL, /atomicAdd\(&materialCounts\[candidate\], 1u\)/);
  assert.ok((classifyWGSL.match(/workgroupBarrier\(\)/g) ?? []).length >= 2);
  assert.doesNotMatch(classifyWGSL, /if \(lane == 0u\)\s*\{[\s\S]*?for \(var ballotLane/);
  assert.doesNotMatch(classifyWGSL, /enable subgroups/);
  const dispatchWGSL = visBufferTileDispatchArgsWGSL();
  assert.match(dispatchWGSL, /dispatchArgs\[materialOffsetBase \+ materialId\] = materialOffset/);
  assert.match(dispatchWGSL, /compactedEntryCount = params\.tilesPerMaterial \* 8u/);

  const buffers: Array<{ label: string; size: number; destroyed: boolean; destroy: () => void }> = [];
  const device = checkGPUBindings({
    queue: { writeBuffer(_buffer: unknown, _offset: number, _data: Uint32Array): void {} },
    createBuffer(descriptor: { label: string; size: number }): (typeof buffers)[number] {
      const buffer = { label: descriptor.label, size: descriptor.size, destroyed: false, destroy(): void { this.destroyed = true; } };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroupLayout(_descriptor: unknown): object { return {}; },
    createShaderModule(descriptor: { code: string }): { code: string } { return descriptor; },
    createPipelineLayout(_descriptor: unknown): object { return {}; },
    createComputePipeline(_descriptor: unknown): object { return {}; },
    createBindGroup(_descriptor: unknown): object { return {}; },
  });
  const encoder = {
    beginComputePass(_descriptor: { label: string }) {
      return {
        setPipeline(_pipeline: unknown): void {},
        setBindGroup(_index: number, _group: unknown): void {},
        dispatchWorkgroups(_x: number, _y: number, _z: number): void {},
        dispatchWorkgroupsIndirect(_buffer: unknown, _offset: number): void {},
        end(): void {},
      };
    },
  };
  const materialCount = 128;
  const width = 1024;
  const height = 512;
  const totalTiles = Math.ceil(width / 8) * Math.ceil(height / 8);
  const compactedBudget = totalTiles * VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE;
  const registry = new SelenaVisBufferShaderRegistry();
  for (let materialId = 0; materialId < materialCount; materialId++) {
    registry.register({ materialId, pipeline: {}, createBindGroup: () => ({}) });
  }
  const owner = {};
  const result = encodeVisBufferTileClassifiedPass({
    device,
    encoder,
    sceneStructsWGSL: "struct GPUSceneViewUniforms {} struct GPUMeshletDesc {}",
    registry,
    cacheOwner: owner,
    viewUniforms: {},
    visTexture: {},
    meshlets: {},
    instancesMaterials: {},
    width,
    height,
    materialCount,
  });
  assert.equal(result?.classifiedTiles, totalTiles);
  const materialTiles = buffers.find((buffer) => buffer.label.endsWith("-material-tiles"));
  const materialCounts = buffers.find((buffer) => buffer.label.endsWith("-material-counts"));
  assert.equal(materialTiles?.size, compactedBudget * 4);
  assert.equal(materialCounts?.size, materialCount * 4 + compactedBudget * 8);
  assert.ok((materialTiles?.size ?? Infinity) < materialCount * totalTiles * 4);
  assert.equal(releaseVisBufferTileBuffers(owner), true);
  assert.equal(releaseVisBufferTileBuffers(owner), false);
  assert.equal(buffers.length, 4);
  assert.ok(buffers.every((buffer) => buffer.destroyed), "all compacted tile buffers are destroyed on release");
});
