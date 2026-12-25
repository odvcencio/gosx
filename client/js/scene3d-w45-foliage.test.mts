import test from "node:test";
import assert from "node:assert/strict";
import {
  createFoliageController,
  defaultFoliageConfig,
  validateFoliageConfig,
  WGSL_FOLIAGE_RENDER,
  WGSL_FOLIAGE_SIM_COMPUTE,
} from "../runtime/scene3d/foliage-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

function assertBalancedBraces(source: string, label: string): void {
  let depth = 0;
  for (const character of source) {
    if (character === "{") depth++;
    if (character === "}") depth--;
    assert.ok(depth >= 0, `${label} has an unmatched closing brace`);
  }
  assert.equal(depth, 0, `${label} has unclosed braces`);
}

test("foliage WGSL exposes simulation, rendering, wind, trample, and translucency", () => {
  assertBalancedBraces(WGSL_FOLIAGE_SIM_COMPUTE, "simulation WGSL");
  assertBalancedBraces(WGSL_FOLIAGE_RENDER, "render WGSL");
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /@compute\s+@workgroup_size\(64\)/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /fn\s+simulateFoliage\s*\(/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /atomicAdd\s*\(/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /frustumPlanes|visibleInFrustum/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /gust0[\s\S]*gust1[\s\S]*gust2/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /trampleField[\s\S]*springRecovery/);
  assert.match(WGSL_FOLIAGE_RENDER, /fn\s+foliageVertex\s*\(/);
  assert.match(WGSL_FOLIAGE_RENDER, /fn\s+foliageFragment\s*\(/);
  assert.match(WGSL_FOLIAGE_RENDER, /rootAO/);
  assert.match(WGSL_FOLIAGE_RENDER, /windNormalTilt/);
  assert.match(WGSL_FOLIAGE_RENDER, /backlitSubsurface/);
});

test("foliage defaults and config validation normalize inputs and reject invalid settings", () => {
  const defaults = defaultFoliageConfig();
  assert.ok(defaults.bladeCount >= 1_000_000);
  const config = validateFoliageConfig({ bladeCount: 32, baseColor: [0.1, 0.2, 0.3], tipColor: [0.3, 0.6, 0.1] });
  assert.equal(config.bladeCount, 32);
  assert.deepEqual(config.baseColor, [0.1, 0.2, 0.3]);
  assert.deepEqual(config.tipColor, [0.3, 0.6, 0.1]);
  assert.throws(() => validateFoliageConfig({ bladeCount: 0 }), RangeError);
  assert.throws(() => validateFoliageConfig({ windSpeed: Number.NaN }), RangeError);
  assert.throws(() => validateFoliageConfig({ baseColor: "#284" as never }), TypeError);
});

test("foliage controller stamps, records indirect simulation and draw, and disposes GPU resources", () => {
  const buffers: Array<{ label: string; size: number; destroyed: number }> = [];
  const writes: Array<{ buffer: unknown; offset: number; bytes: number }> = [];
  const passCalls: string[] = [];
  const dispatches: number[] = [];
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: unknown, offset: number, data: ArrayBufferView) {
        writes.push({ buffer, offset, bytes: data.byteLength });
      },
    },
    createBuffer(descriptor: { label: string; size: number; usage: number }) {
      const buffer = {
        label: descriptor.label,
        size: descriptor.size,
        destroyed: 0,
        destroy() { this.destroyed++; },
      };
      buffers.push(buffer);
      return buffer;
    },
    createShaderModule(descriptor: { label: string; code: string }) { return descriptor; },
    createComputePipeline(_descriptor: Record<string, unknown>) {
      return { getBindGroupLayout(index: number) { return { index, kind: "compute" }; } };
    },
    createRenderPipeline(_descriptor: Record<string, unknown>) {
      return { getBindGroupLayout(index: number) { return { index, kind: "render" }; } };
    },
    createBindGroup(descriptor: { label: string; layout: unknown; entries: readonly { binding: number; resource: unknown }[] }) { return descriptor; },
  });

  const controller = createFoliageController(device, { bladeCount: 128 });
  assert.equal(controller.stats().bladeCount, 128);
  controller.stampTrample(2, -3, 1.25, 0.8);
  assert.equal(controller.stats().trampleStamps, 1);
  const encoder = {
    beginComputePass() {
      return {
        setPipeline() { passCalls.push("compute-pipeline"); },
        setBindGroup() { passCalls.push("compute-bind-group"); },
        dispatchWorkgroups(count: number) { dispatches.push(count); },
        end() { passCalls.push("compute-end"); },
      };
    },
  };
  controller.recordSim(encoder, { deltaTime: 1 / 30, time: 2, cameraPosition: [0, 1, 0] });
  const renderPass = {
    setPipeline() { passCalls.push("render-pipeline"); },
    setBindGroup() { passCalls.push("render-bind-group"); },
    drawIndirect(_buffer: unknown, offset: number) { assert.equal(offset, 0); passCalls.push("draw-indirect"); },
  };
  controller.recordDraw(renderPass, { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 },
    { frame: {}, lights: {}, fog: {}, environment: {} });
  assert.deepEqual(dispatches, [2]);
  assert.ok(passCalls.includes("draw-indirect"));
  assert.equal(controller.stats().frameCount, 1);
  assert.ok(writes.length >= 5);

  controller.dispose();
  controller.dispose();
  assert.equal(controller.stats().disposed, true);
  assert.equal(buffers.length, 5);
  assert.ok(buffers.every((buffer) => buffer.destroyed === 1));
  assert.throws(() => controller.stampTrample(0, 0), /disposed/);
});

test("followCamera packs cell-anchored window uniforms, hashCell WGSL, continuous wind phase, and survives origin shifts", () => {
  assert.equal(defaultFoliageConfig().followCamera, false);
  assert.equal(validateFoliageConfig({ followCamera: true }).followCamera, true);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /windowOrigin:\s*vec4<f32>/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /windowCell:\s*vec4<i32>/);
  assert.match(WGSL_FOLIAGE_SIM_COMPUTE, /fn\s+hashCell\s*\(/);

  const uniformWrites: ArrayBuffer[] = [];
  const trampleWrites: Float32Array[] = [];
  let terrainBufferCreates = 0;
  let terrainBufferDestroys = 0;
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: any, _offset: number, data: ArrayBufferView) {
        const copy = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
        if (buffer.label === "procedural-foliage-uniforms") uniformWrites.push(copy.buffer);
        if (buffer.label === "procedural-foliage-trample-ring") trampleWrites.push(new Float32Array(copy.buffer));
      },
    },
    createBuffer(descriptor: { label: string; size: number; usage: number }) {
      if (descriptor.label === "procedural-foliage-terrain-heights") terrainBufferCreates++;
      return {
        ...descriptor,
        destroy() {
          if (descriptor.label === "procedural-foliage-terrain-heights") terrainBufferDestroys++;
        },
      };
    },
    createShaderModule: (descriptor: any) => descriptor,
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: (descriptor: any) => descriptor,
  });
  const encoder = {
    beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
  };

  const controller = createFoliageController(device, { bladeCount: 16, fieldSize: 40, followCamera: true });
  const heights = new Float32Array([0, 0.25, 0.75, 1]);
  const t0 = { columns: 2, rows: 2, minX: -100, minZ: -100, sizeX: 200, sizeZ: 200, baseY: 0, scale: 10, heights };
  controller.setTerrain(t0);
  const createsAfterFirst = terrainBufferCreates;
  const destroysAfterFirst = terrainBufferDestroys;

  // Same heights array with shifted origin must NOT reallocate terrain buffer.
  const t1 = { ...t0, minX: -1124, minZ: 412, baseY: -5 };
  controller.setTerrain(t1);
  assert.equal(terrainBufferCreates, createsAfterFirst, "terrain buffer must not reallocate when heights match");
  assert.equal(terrainBufferDestroys, destroysAfterFirst);

  // World camera at (2000, 2, -1000), origin A = (1024, 0, -512) -> local cam = (976, 2, -488).
  controller.recordSim(encoder, { deltaTime: 1 / 60, time: 1, cameraPosition: [976, 2, -488], worldOrigin: { x: 1024, y: 0, z: -512 } });
  const bufA = uniformWrites.at(-1)!;
  assert.equal(bufA.byteLength, 272, "uniform buffer should be 68 floats (272 bytes)");
  const fA = new Float32Array(bufA);
  const iA = new Int32Array(bufA);
  // columns = 4, step = 40/4 = 10; worldCam = (2000, -1000) -> baseCell = (200-2, -100-2) = (198, -102).
  assert.deepEqual([iA[64], iA[65], iA[66], iA[67]], [198, -102, 1, 0]);
  assert.equal(fA[60], 198 * 10 - 1024);
  assert.equal(fA[61], -102 * 10 + 512);
  assert.equal(fA[62], 10);
  assert.equal(fA[63], 10);
  assert.ok(Math.abs(fA[49] - (1024 * 0.071 + -512 * 0.113)) < 1e-4, `wind phase offset = ${fA[49]}`);
  assert.equal(fA[52], -1124);
  assert.equal(fA[53], 412);
  assert.equal(fA[56], -5);

  // Origin B = (1536, 0, -1024), same world camera -> local cam = (464, 2, 24).
  controller.recordSim(encoder, { deltaTime: 1 / 60, time: 1, cameraPosition: [464, 2, 24], worldOrigin: [1536, 0, -1024] });
  const bufB = uniformWrites.at(-1)!;
  const fB = new Float32Array(bufB);
  const iB = new Int32Array(bufB);
  assert.deepEqual([iB[64], iB[65], iB[66], iB[67]], [198, -102, 1, 0], "world cell indices stay invariant across rebase");
  assert.equal(fB[60], 198 * 10 - 1536);
  assert.equal(fB[61], -102 * 10 + 1024);
  assert.ok(Math.abs(fB[49] - (1536 * 0.071 + -1024 * 0.113)) < 1e-4);

  // In-place terrain mutation refreshes uniform bounds without reallocation.
  t1.minX = -1636;
  t1.minZ = 924;
  controller.setTerrain(t1);
  controller.recordSim(encoder, { deltaTime: 1 / 60, time: 1, cameraPosition: [464, 2, 24], worldOrigin: [1536, 0, -1024] });
  const fC = new Float32Array(uniformWrites.at(-1)!);
  assert.equal(terrainBufferCreates, createsAfterFirst);
  assert.equal(fC[52], -1636);
  assert.equal(fC[53], 924);

  // shiftTrample moves active stamps and held positions and uploads the buffer.
  controller.pressTrample("runner", 50, -30, 2);
  controller.shiftTrample(-512, 256);
  const shifted = trampleWrites.at(-1)!;
  assert.equal(shifted[0], 50 - 512);
  assert.equal(shifted[1], -30 + 256);

  // Legacy followCamera=false keeps windowCell[2]=0 and wind phase offset 0.
  const legacy = createFoliageController(device, { bladeCount: 16, fieldSize: 40 });
  legacy.recordSim(encoder, { deltaTime: 1 / 60, time: 1, cameraPosition: [464, 2, 24], worldOrigin: { x: 1536, z: -1024 } });
  const bufL = uniformWrites.at(-1)!;
  assert.equal(new Int32Array(bufL)[66], 0);
  assert.equal(new Float32Array(bufL)[49], 0);

  controller.dispose();
  legacy.dispose();
});
