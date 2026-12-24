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
