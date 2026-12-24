import test from "node:test";
import assert from "node:assert/strict";
import {
  DRAW_INDEXED_INDIRECT_ARGS_BYTES,
  createGPUDrivenSubgroupController,
  generateClusterLightTileWGSL,
  generateCullLODIndirectWGSL,
  generateRadixSortWGSL,
  packDrawIndexedIndirectArgs,
  selectInstanceLOD,
  type GPUDrivenOwnedBuffer,
  type GPUDrivenSubgroupDevice,
} from "../runtime/scene3d/gpu-driven-subgroups.mts";

function assertBalancedWGSL(source: string): void {
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const closing = new Set(Object.values(pairs));
  const stack: string[] = [];
  for (const char of source) {
    if (pairs[char]) stack.push(pairs[char]);
    else if (closing.has(char)) assert.equal(stack.pop(), char, `unbalanced ${char}`);
  }
  assert.equal(stack.length, 0, "unclosed WGSL delimiter");
}

const subgroupVariants = [
  generateCullLODIndirectWGSL({ subgroups: true, lodCount: 4, useHiZ: true }),
  generateRadixSortWGSL({ subgroups: true }),
  generateClusterLightTileWGSL({ subgroups: true }),
];
const scalarVariants = [
  generateCullLODIndirectWGSL({ subgroups: false, lodCount: 3, useHiZ: false }),
  generateRadixSortWGSL({ subgroups: false }),
  generateClusterLightTileWGSL({ subgroups: false }),
];

test("subgroup WGSL variants opt in and use subgroup compaction/reduction", () => {
  for (const source of subgroupVariants) assert.match(source, /^enable subgroups;/);
  // The subgroup built-ins the WGSL specification defines (section 17.12).
  const defined = new Set(["Add", "All", "And", "Any", "Ballot", "Broadcast", "BroadcastFirst", "Elect", "ExclusiveAdd",
    "ExclusiveMul", "InclusiveAdd", "InclusiveMul", "Max", "Min", "Mul", "Or", "Shuffle", "ShuffleDown", "ShuffleUp",
    "ShuffleXor", "Xor"].map((name) => `subgroup${name}`));
  for (const source of subgroupVariants) {
    for (const [, name] of source.matchAll(/\b(subgroup[A-Z]\w*)\(/g)) assert.ok(defined.has(name!), `${name} is not a WGSL built-in`);
  }
  assert.match(subgroupVariants[0], /subgroupExclusiveAdd\(/);
  assert.match(subgroupVariants[1], /subgroupAdd\(/);
  assert.match(subgroupVariants[2], /subgroupOr\(/);
});

test("scalar WGSL variants omit subgroup enable and retain atomic fallbacks", () => {
  for (const source of scalarVariants) {
    assert.equal(source.includes("enable subgroups;"), false);
  }
  assert.match(scalarVariants[0], /atomicAdd\(&drawArgs/);
  assert.match(scalarVariants[1], /atomicAdd\(&histogram/);
  assert.match(scalarVariants[2], /atomicOr\(&tileMasks/);
  assert.equal(
    generateRadixSortWGSL({ subgroups: true, features: new Set() }).includes("enable subgroups;"),
    false,
  );
});

test("all generated subgroup and scalar variants have balanced WGSL delimiters and entry points", () => {
  const variants = [...subgroupVariants, ...scalarVariants];
  for (const source of variants) assertBalancedWGSL(source);
  for (const source of [subgroupVariants[0], scalarVariants[0]]) {
    assert.match(source, /fn cullInstances\(/);
  }
  for (const source of [subgroupVariants[1], scalarVariants[1]]) {
    assert.match(source, /fn radixHistogram\(/);
    assert.match(source, /fn radixPrefix\(/);
    assert.match(source, /fn radixScatter\(/);
  }
  for (const source of [subgroupVariants[2], scalarVariants[2]]) {
    assert.match(source, /fn cullClusterLights\(/);
  }
});

test("CPU LOD selection and indirect args packing match the 20-byte WebGPU layout", () => {
  assert.equal(selectInstanceLOD(50), 0);
  assert.equal(selectInstanceLOD(20), 1);
  assert.equal(selectInstanceLOD(5), 2);
  assert.equal(selectInstanceLOD(1), 3);
  assert.equal(selectInstanceLOD({ projectedRadiusPx: 7, thresholds: [32, 8, 2], lodCount: 3 }), 2);

  const packed = packDrawIndexedIndirectArgs({
    indexCount: 0x12345678,
    instanceCount: 7,
    firstIndex: 0x10203040,
    baseVertex: -3,
    firstInstance: 99,
  });
  assert.equal(DRAW_INDEXED_INDIRECT_ARGS_BYTES, 20);
  assert.equal(packed.byteLength, 20);
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  assert.deepEqual(
    [
      view.getUint32(0, true),
      view.getUint32(4, true),
      view.getUint32(8, true),
      view.getInt32(12, true),
      view.getUint32(16, true),
    ],
    [0x12345678, 7, 0x10203040, -3, 99],
  );
  assert.deepEqual(
    [...packDrawIndexedIndirectArgs(1, 2, 3, 4, 5)],
    [1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0, 5, 0, 0, 0],
  );
});

test("controller negotiates scalar fallback and disposes every owned buffer", () => {
  const createdBuffers: Array<GPUDrivenOwnedBuffer & { destroyed: boolean }> = [];
  const shaderModules: Array<{ code: string }> = [];
  const pipelineEntries: string[] = [];
  const device: GPUDrivenSubgroupDevice = {
    features: new Set(["indirect-first-instance"]),
    createShaderModule(descriptor) {
      const module = { code: descriptor.code };
      shaderModules.push(module);
      return module;
    },
    createComputePipeline(descriptor) {
      pipelineEntries.push(descriptor.compute.entryPoint);
      return { entryPoint: descriptor.compute.entryPoint };
    },
    createBuffer(descriptor) {
      const buffer = {
        label: descriptor.label,
        size: descriptor.size,
        usage: descriptor.usage,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      createdBuffers.push(buffer);
      return buffer;
    },
  };
  const controller = createGPUDrivenSubgroupController(device, { maxInstances: 512, maxLights: 32 });
  assert.equal(controller.subgroups, false);
  assert.equal(shaderModules.length, 3);
  assert.equal(pipelineEntries.length, 5);
  for (const source of [controller.shaders.cull, controller.shaders.radix, controller.shaders.cluster]) {
    assert.equal(source.includes("enable subgroups;"), false);
  }
  assert.equal(controller.indirectArgsLayout.byteSize, 20);
  assert.equal(createdBuffers.length, 9);
  controller.dispose();
  controller.dispose();
  assert.ok(createdBuffers.every((buffer) => buffer.destroyed));
});

test("the controller dispatches only the stages that have bind groups", () => {
  const passes: Array<{ label: string; groups: number }> = [];
  const device: GPUDrivenSubgroupDevice = {
    createShaderModule: () => ({}),
    createComputePipeline: (descriptor) => ({ entryPoint: descriptor.compute.entryPoint }),
    createBuffer: () => ({}),
  };
  const controller = createGPUDrivenSubgroupController(device, { maxInstances: 64, maxLights: 32 });
  const encoder = {
    beginComputePass(descriptor?: { label?: string }) {
      const pass = { label: descriptor?.label ?? "", groups: 0 };
      passes.push(pass);
      return { setPipeline() {}, setBindGroup() { pass.groups += 1; }, dispatchWorkgroups() {}, end() {} };
    },
  };
  controller.recordFrame(encoder, {});
  controller.recordFrame(encoder, { radixPassBindGroups: [{}, {}] });
  assert.deepEqual(passes, []);

  controller.recordFrame(encoder, {
    instanceCount: 64,
    lightCount: 1,
    cullBindGroup: {},
    clusterBindGroup: {},
    radixPassBindGroups: Array.from({ length: 24 }, () => ({})),
  });
  assert.equal(passes.length, 26);
  assert.ok(passes.every((pass) => pass.groups === 1));
  assert.equal(passes[24]!.label, "gpu-driven-cull-lod", "culling reads the sorted order, so it follows the sort");
});
