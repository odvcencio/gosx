import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import {
  SelenaVisBufferShaderRegistry,
  VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE,
  encodeVisBufferTileClassifiedPass,
  releaseVisBufferTileBuffers,
  visBufferTileClassifyWGSL,
  visBufferTileDispatchArgsWGSL,
} from "../runtime/scene3d/visbuffer-tile-classify.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readSceneSource(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function loadVisBufferContext(): ReturnType<typeof vm.createContext> {
  const relativePath = "client/runtime/scene3d/visbuffer-wgpu.ts";
  const source = readSceneSource(relativePath);
  const output = stripTypeScriptTypes(source, { mode: "strip" });
  const context = vm.createContext({ window: {} as Record<string, unknown> });
  vm.runInContext(output, context, { filename: relativePath });
  return context;
}

test("VisBuffer hybrid mode partitions survivors and dispatches the <=4px microclusters through SW", () => {
  const source = readSceneSource("client/runtime/scene3d/visbuffer-wgpu.ts");
  const earlyCull = source.indexOf("st.gpuScene.dispatchEarlyCull(encoder, cullArgs)");
  const lateCull = source.indexOf("st.gpuScene.dispatchLateCull(encoder, cullArgs)");
  const hybridDispatch = source.indexOf("visBufferExecuteHybridSWRaster(st, device, encoder, frame)");
  assert.ok(earlyCull >= 0 && lateCull > earlyCull && hybridDispatch > lateCull, "early/late Hi-Z culling remains shared and precedes SW dispatch");
  assert.match(source, /st\.opts\?\.hybridSW/);
  assert.match(source, /ctx\.scene\.partitionSurvivingClusters\(ctx\.clusters, threshold\)/);
  assert.match(source, /scene\.dispatchSWRaster\(pass, controller\)/);

  const calls: string[] = [];
  const indirectArgs = { label: "sw-indirect" };
  const rasterPass = { end(): void { calls.push("end"); } };
  const controller = {
    updateTriangleCount(count: number): void { calls.push(`count:${count}`); },
    dispatch(pass: unknown, args: unknown): void {
      assert.equal(pass, rasterPass);
      assert.equal(args, indirectArgs);
      calls.push("dispatch");
    },
  };
  const clusters = [
    { screenExtentPx: 9, triangleCount: 3 },
    { screenExtentPx: 4, triangleCount: 5 },
    { screenExtentPx: 1, triangleCount: 2 },
  ];
  const partitionCalls: Array<{ threshold: number; hardware: number[]; software: number[] }> = [];
  const scene = {
    partitionSurvivingClusters(candidates: typeof clusters, threshold: number) {
      const hwClusters = candidates.filter((cluster) => cluster.screenExtentPx > threshold);
      const swClusters = candidates.filter((cluster) => cluster.screenExtentPx <= threshold);
      partitionCalls.push({ threshold, hardware: hwClusters.map((cluster) => cluster.screenExtentPx), software: swClusters.map((cluster) => cluster.screenExtentPx) });
      return { hwClusters, swClusters, swTriangleCount: swClusters.reduce((sum, cluster) => sum + cluster.triangleCount, 0) };
    },
    swIndirectArgsBuffer: () => indirectArgs,
    dispatchSWRaster(pass: unknown, rasterController: typeof controller): boolean {
      rasterController.updateTriangleCount(7);
      rasterController.dispatch(pass, indirectArgs);
      return true;
    },
  };
  const context = loadVisBufferContext();
  const executeHybrid = vm.runInContext("visBufferExecuteHybridSWRaster", context) as (
    state: unknown,
    device: unknown,
    encoder: { beginComputePass: () => typeof rasterPass },
    frame: { width: number; height: number; survivingClusters: typeof clusters; swRasterController: typeof controller },
  ) => boolean;
  const rendered = executeHybrid(
    { opts: { hybridSW: true }, gpuScene: scene },
    {},
    { beginComputePass: () => rasterPass },
    { width: 16, height: 16, survivingClusters: clusters, swRasterController: controller },
  );
  assert.equal(rendered, true);
  assert.deepEqual(partitionCalls, [{ threshold: 4, hardware: [9], software: [4, 1] }]);
  assert.deepEqual(calls, ["count:7", "dispatch", "end"]);

  const disabled = executeHybrid({ opts: { hybridSW: false }, gpuScene: scene }, {}, { beginComputePass: () => rasterPass }, {
    width: 16, height: 16, survivingClusters: clusters, swRasterController: controller,
  });
  assert.equal(disabled, false);
  assert.equal(partitionCalls.length, 1, "hybrid routing is inert when disabled");
});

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
