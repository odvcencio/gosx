// The water-wake frame as the lazy dispatch drives it: emitters from scene
// nodes, the simulation window, and the GPU work it costs.
import test from "node:test";
import assert from "node:assert/strict";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const root: any = (globalThis as any).window = globalThis;
await import("../runtime/scene3d/water-wakes-bridge.ts");
const api = root.__gosx_scene3d_water_wakes_api;

function harness(setting: any) {
  const work = { passes: 0, bytes: 0, textureBytes: 0, resources: 0, uniforms: [] as number[][], emitters: [] as number[][] };
  const made = (descriptor: any) => { work.resources++; return { label: descriptor.label, destroy() {} }; };
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: any, _offset: number, data: Float32Array) {
        work.bytes += data.byteLength;
        if (buffer.label === "water-wakes-simulation-uniforms") work.uniforms.push(Array.from(data));
        if (buffer.label === "water-wakes-emitters") work.emitters.push(Array.from(data));
      },
      writeTexture() {},
    },
    createBuffer: made,
    createTexture(descriptor: any) {
      if (descriptor.format === "rgba16float") work.textureBytes += descriptor.size.width * descriptor.size.height * 8;
      return { ...made(descriptor), createView() { return {}; } };
    },
    createShaderModule(descriptor: any) { return descriptor; },
    createComputePipeline() { return { getBindGroupLayout: (index: number) => ({ index }) }; },
    createBindGroup(descriptor: any) { return descriptor; },
  });
  const encoder = { beginComputePass() { work.passes++; return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }; } };
  const owner = {};
  const bodies: any[] = [];
  const frame = (deltaSeconds = 1 / 60) => {
    const before = { passes: work.passes, bytes: work.bytes };
    api.renderWaterWakesFrame({ owner, device, encoder, environment: { waterWakes: setting }, bundle: { meshObjects: bodies }, deltaSeconds, cameraPosition: [0, 10, 0] });
    return { passes: work.passes - before.passes, bytes: work.bytes - before.bytes };
  };
  const place = (id: string, x: number, z: number) => {
    const found = bodies.find((body) => body.id === id);
    const bounds = { minX: x - 0.5, maxX: x + 0.5, minZ: z - 0.5, maxZ: z + 0.5 };
    if (found) found.bounds = bounds; else bodies.push({ id, bounds });
  };
  return { work, device, owner, frame, place, bodies };
}

const authored = (count: number) => ({ enabled: true, emitters: Array.from({ length: count }, (_, i) => ({ x: i % 8, z: i >> 3, directionX: 1, speed: 2 })) });

test("wakes that are off cost nothing", () => {
  for (const setting of [undefined, false, { enabled: false }]) {
    const h = harness(setting);
    assert.deepEqual(h.frame(), { passes: 0, bytes: 0 });
    assert.equal(h.work.resources, 0);
  }
});

test("GPU work per frame with 0, 1 and 64 emitters, and texture memory", () => {
  for (const [count, passes, bytes] of [[0, 0, 0], [1, 2, 32 + 64], [64, 2, 64 * 32 + 64]]) {
    const h = harness(authored(count));
    h.frame(0); // creation: buffers and textures, once
    for (let i = 0; i < 3; i++) assert.deepEqual(h.frame(), { passes, bytes }, `${count} emitters, frame ${i}`);
    assert.equal(h.work.textureBytes, 4 * 256 * 256 * 8);
    assert.equal(api.field(h.device).active, count > 0);
    api.disposeWaterWakes(h.owner);
    assert.equal(api.field(h.device), null);
  }
});

test("a long frame substeps to stay stable", () => {
  const h = harness(authored(1));
  h.frame(0);
  assert.deepEqual(h.frame(0.1), { passes: 4 + 1, bytes: 32 + 2 * 64 });
});

test("an emitter follows its node, and only while the node moves", () => {
  const h = harness({ enabled: true, emitters: [{ nodeId: "body", width: 2 }] });
  h.place("body", 1, 1);
  assert.equal(h.frame().passes, 0, "one sample has no velocity");
  assert.equal(h.frame().passes, 0, "a still node leaves still water");
  h.place("body", 1.05, 1);
  h.frame(); // the still time counts, so the speed is 0.05 m over two frames
  const [x, z, directionX, directionZ, phase, strength, width, foam] = h.work.emitters.at(-1)!;
  const field = api.field(h.device);
  assert.ok(field.active);
  assert.ok(Math.abs(x + field.originX - 1.05) < 1e-4 && Math.abs(z + field.originZ - 1) < 1e-4);
  assert.deepEqual([directionX, directionZ, width, foam], [1, 0, 2, 1]);
  assert.ok(Math.abs(phase - 1.5 * 1.4 / 60) < 1e-4, `the waves of a body at 1.5 m/s advanced ${phase}`);
  assert.equal(strength, 1);
});

test("a paused scene holds the water; a teleport and a missing node leave no wake", () => {
  const h = harness({ enabled: true, emitters: [{ nodeId: "body" }, { nodeId: "ghost" }] });
  h.place("body", 0, 0); h.frame();
  h.place("body", 0.1, 0); h.frame();
  assert.equal(h.work.emitters.at(-1)!.length, 8, "the missing node adds no emitter");
  assert.deepEqual(h.frame(0), { passes: 0, bytes: 0 });
  h.place("body", 500, 0); h.frame();
  assert.equal(h.work.emitters.at(-1)!.length, 0, "a jump is not a velocity");
  h.bodies.length = 0;
  h.frame();
  assert.equal(h.work.emitters.at(-1)!.length, 0);
});

test("the window moves with the emitters by whole cells", () => {
  const h = harness({ enabled: true, emitters: [{ nodeId: "body" }] });
  h.place("body", 1000, -2000); h.frame();
  h.place("body", 1000.1, -2000); h.frame();
  const first = api.field(h.device).originX;
  assert.ok(Math.abs(first - 1000) <= 0.25 && api.field(h.device).originZ === -2000);
  for (let i = 2; i <= 100; i++) { h.place("body", 1000 + i * 0.1, -2000); h.frame(); }
  const field = api.field(h.device);
  assert.ok(field.originX > first && field.originX % 0.25 === 0, `origin ${field.originX}`);
  const shifts = h.work.uniforms.map((u) => u[12]).filter((shift) => shift !== 0 && shift < 512);
  assert.equal(shifts.reduce((sum, shift) => sum + shift, 0), (field.originX - first) / 0.25);
});

test("idle water stops costing once the wake has died away", () => {
  const h = harness({ enabled: true, emitters: [{ nodeId: "body" }] });
  h.place("body", 0, 0); h.frame();
  h.place("body", 1, 0); h.frame();
  for (let i = 0; i < 25 * 10; i++) h.frame(0.1);
  assert.deepEqual(h.frame(0.1), { passes: 0, bytes: 0 });
  assert.equal(api.field(h.device).active, false);
});
