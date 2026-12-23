import test from "node:test";
import assert from "node:assert/strict";
import {
  createWaterWakeController,
  defaultWaterWakeConfig,
  packWakeEmitters,
  WGSL_WATER_CAUSTICS_REFRACT,
  WGSL_WATER_WAKE_SIM_COMPUTE,
  type WaterWakeEmitter,
} from "../runtime/scene3d/water-wakes-wgpu.mts";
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

test("water wake WGSL exposes shallow-water, Kelvin wake, foam, and refractive caustics stages", () => {
  assertBalancedBraces(WGSL_WATER_WAKE_SIM_COMPUTE, "wake simulation WGSL");
  assertBalancedBraces(WGSL_WATER_CAUSTICS_REFRACT, "caustics WGSL");
  assert.match(WGSL_WATER_WAKE_SIM_COMPUTE, /@compute\s+@workgroup_size\(8, 8, 1\)/);
  assert.match(WGSL_WATER_WAKE_SIM_COMPUTE, /fn\s+simulateWaterWakes\s*\(/);
  assert.match(WGSL_WATER_WAKE_SIM_COMPUTE, /laplacian/);
  assert.match(WGSL_WATER_WAKE_SIM_COMPUTE, /fn\s+kelvinWake\s*\(/);
  assert.match(WGSL_WATER_WAKE_SIM_COMPUTE, /foamSource[\s\S]*advectedFoam[\s\S]*foamDecay/);
  assert.match(WGSL_WATER_WAKE_SIM_COMPUTE, /sponge/);
  assert.match(WGSL_WATER_CAUSTICS_REFRACT, /fn\s+computeWaterCaustics\s*\(/);
  assert.match(WGSL_WATER_CAUSTICS_REFRACT, /jacobian/);
  assert.match(WGSL_WATER_CAUSTICS_REFRACT, /refract\s*\(/);
  assert.match(WGSL_WATER_CAUSTICS_REFRACT, /ior\.x[\s\S]*ior\.y[\s\S]*ior\.z/);
  assert.match(WGSL_WATER_CAUSTICS_REFRACT, /beerLambert[\s\S]*absorption/);
});

test("water wake defaults and emitter packing normalize headings and pad the fixed-capacity upload", () => {
  const defaults = defaultWaterWakeConfig();
  assert.equal(defaults.resolution, 256);
  assert.notEqual(defaults.caustics.iorRed, defaults.caustics.iorBlue);
  const emitters: WaterWakeEmitter[] = [
    { x: 3, z: -2, directionX: 3, directionZ: 4, phase: 6, strength: 0.7, width: 2, foam: 0.4 },
  ];
  const packed = packWakeEmitters(emitters, 2);
  assert.equal(packed.length, 16);
  assert.deepEqual(Array.from(packed.slice(0, 8)), [3, -2, Math.fround(0.6), Math.fround(0.8), 6, Math.fround(0.7), 2, Math.fround(0.4)]);
  assert.deepEqual(Array.from(packed.slice(8)), new Array(8).fill(0));
  assert.throws(() => packWakeEmitters(emitters, 0), RangeError);
  assert.throws(() => packWakeEmitters([{ ...emitters[0], directionX: 0, directionZ: 0 }], 1), /direction/);
});

test("water wake controller records ping-pong simulation and caustics passes and disposes resources", () => {
  const buffers: Array<{ label: string; destroyed: number }> = [];
  const textures: Array<{ label: string; destroyed: number; createView(): unknown }> = [];
  const bindGroups: Array<{ label: string; entries: readonly { binding: number; resource: unknown }[] }> = [];
  const writes: Array<{ buffer: unknown; bytes: number }> = [];
  const textureWrites: unknown[] = [];
  const dispatches: Array<[number, number]> = [];
  const boundGroups: string[] = [];
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: unknown, _offset: number, data: ArrayBufferView) { writes.push({ buffer, bytes: data.byteLength }); },
      writeTexture(destination: unknown) { textureWrites.push(destination); },
    },
    createBuffer(descriptor: { label: string }) {
      const buffer = { label: descriptor.label, destroyed: 0, destroy() { this.destroyed++; } };
      buffers.push(buffer);
      return buffer;
    },
    createTexture(descriptor: { label: string }) {
      const texture = {
        label: descriptor.label,
        destroyed: 0,
        createView() { return { texture: this }; },
        destroy() { this.destroyed++; },
      };
      textures.push(texture);
      return texture;
    },
    createShaderModule(descriptor: { label: string; code: string }) { return descriptor; },
    createComputePipeline(_descriptor: Record<string, unknown>) {
      return { getBindGroupLayout(index: number) { return { index }; } };
    },
    createBindGroup(descriptor: { label: string; entries: readonly { binding: number; resource: unknown }[] }) {
      bindGroups.push(descriptor);
      return descriptor;
    },
  });
  const encoder = {
    beginComputePass() {
      return {
        setPipeline() {},
        setBindGroup(_index: number, group: { label: string }) { boundGroups.push(group.label); },
        dispatchWorkgroups(x: number, y: number) { dispatches.push([x, y]); },
        end() {},
      };
    },
  };
  const controller = createWaterWakeController(device, { resolution: 16, maxEmitters: 2 });
  const firstCausticsView = controller.causticsView();
  controller.step(encoder, 1 / 60, [{ x: 0, z: 1, directionX: 1, directionZ: 0, phase: 3, strength: 0.6, width: 1.5, foam: 0.5 }]);
  controller.step(encoder, 1 / 30);
  assert.equal(controller.causticsView(), firstCausticsView);
  assert.deepEqual(boundGroups, [
    "water-wakes-simulation-bind-group-0",
    "water-wakes-caustics-bind-group-1",
    "water-wakes-simulation-bind-group-1",
    "water-wakes-caustics-bind-group-0",
  ]);
  assert.deepEqual(dispatches, [[2, 2], [2, 2], [2, 2], [2, 2]]);
  assert.equal(textures.length, 4);
  assert.equal(textureWrites.length, 4);
  assert.equal(writes.length, 6);

  // Emitters past maxEmitters are reported once, not dropped in silence.
  const warnings: string[] = [], warn = console.warn;
  console.warn = (message: string) => { warnings.push(message); };
  const emitter = { x: 0, z: 0, directionX: 1, directionZ: 0, phase: 0, strength: 1, width: 1, foam: 0 };
  try {
    controller.step(encoder, 1 / 60, [emitter, emitter, emitter]);
    controller.step(encoder, 1 / 60, [emitter, emitter, emitter]);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /only the first 2 of 3 emitters/);

  controller.dispose();
  controller.dispose();
  assert.ok(buffers.every((buffer) => buffer.destroyed === 1));
  assert.ok(textures.every((texture) => texture.destroyed === 1));
  assert.throws(() => controller.step(encoder, 0), /disposed/);
  assert.throws(() => controller.causticsView(), /disposed/);
});
