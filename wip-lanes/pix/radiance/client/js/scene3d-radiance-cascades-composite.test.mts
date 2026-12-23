// The cascades must reach the image: the resolved radiance is composited onto
// the scene color, whether or not GI consumes it too.
import assert from "node:assert/strict";
import test from "node:test";

import { createRadianceCascadesController, RADIANCE_CASCADES_WGSL } from "../runtime/scene3d/radiance-cascades-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

function counting() {
  const passes: string[] = [];
  let bytes = 0;
  const device: any = checkGPUBindings({
    createTexture: (d: any) => {
      const size = d.size[0] * d.size[1] * 8;
      bytes += size;
      return { createView: () => ({}), destroy: () => { bytes -= size; } };
    },
    createSampler: () => ({}),
    createShaderModule: (d: any) => ({ code: d.code }),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
  });
  const encoder: any = {
    beginComputePass: (d: any) => {
      passes.push(d.label);
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
  };
  return { device, encoder, passes, bytes: () => bytes };
}

test("composite writes the lit scene in one pass after the cascades", () => {
  const { device, encoder, passes, bytes } = counting();
  const controller = createRadianceCascadesController(device, { config: { cascadeCount: 3, width: 64, height: 32 } });
  assert.equal(controller.composite(encoder, {}), null, "composited before any cascade was rendered");
  assert.equal(controller.render(encoder, { sourceView: {} }), true);
  const lit = controller.composite(encoder, {});
  assert.ok(lit && lit !== controller.outputView());
  assert.equal(passes.length, 4);
  assert.equal(passes.at(-1), "radiance-cascades-composite-pass");
  // One texture for the first cascade and one for the composite, a texel per
  // probe. The next two cascades keep a grid per ray, twice: their light, and
  // what their first sample saw. That is 8 x 8 grids of 32 x 16 probes for 64
  // rays, and 12 x 11 grids of 16 x 8 probes for 128.
  const size = (64 * 32 + 2 * (256 * 128 + 192 * 88) + 64 * 32) * 8;
  assert.equal(bytes(), size);
  controller.render(encoder, { sourceView: {} });
  assert.equal(controller.composite(encoder, {}), lit);
  assert.equal(bytes(), size);
  controller.dispose();
  assert.equal(bytes(), 0);
});

test("only bright pixels block a ray, so far cascades still contribute", () => {
  const trace = RADIANCE_CASCADES_WGSL.trace({ cascade: 0, sampleCount: 4, angularStart: 0, angularEnd: 6.28, angularStep: 1.57, rayNear: 0, rayFar: 1, probeSpacing: 1 });
  assert.match(trace, /let weight = [^;]*radianceSample\.r\b/);
});
