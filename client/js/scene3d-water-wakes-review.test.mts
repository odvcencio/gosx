// Water wakes: resource lifetime, wave phase, node poses, slow displays and
// how long an old wake is kept.
import test from "node:test";
import assert from "node:assert/strict";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const root: any = (globalThis as any).window = globalThis;
const { wakeNodePose } = await import("../runtime/scene3d/water-wakes-bridge.ts");
const api = root.__gosx_scene3d_water_wakes_api;

function harness() {
  const work = { destroyed: [] as string[], emitters: [] as number[][], uniforms: [] as number[][] };
  const submitted: (() => void)[] = [];
  const made = (descriptor: any) => ({ label: descriptor.label, destroy() { work.destroyed.push(descriptor.label); } });
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: any, _offset: number, data: Float32Array) {
        if (buffer.label === "water-wakes-emitters") work.emitters.push(Array.from(data));
        if (buffer.label === "water-wakes-simulation-uniforms") work.uniforms.push(Array.from(data));
      },
      writeTexture() {},
      onSubmittedWorkDone: () => new Promise<void>((done) => submitted.push(done)),
    },
    createBuffer: made,
    createTexture(descriptor: any) { return { ...made(descriptor), createView() { return { of: descriptor.label }; } }; },
    createShaderModule(descriptor: any) { return descriptor; },
    createComputePipeline() { return { getBindGroupLayout: (index: number) => ({ index }) }; },
    createBindGroup(descriptor: any) { return descriptor; },
  });
  const encoder = { beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }; } };
  const owner = {};
  const bundle: any = { meshObjects: [] };
  const frame = (setting: any, deltaSeconds = 1 / 60) =>
    api.renderWaterWakesFrame({ owner, device, encoder, environment: { waterWakes: setting }, bundle, deltaSeconds, cameraPosition: [0, 10, 0] });
  const submit = async () => { for (const done of submitted.splice(0)) done(); await new Promise((r) => setImmediate(r)); };
  return { work, device, owner, bundle, frame, submit };
}

const moving = { x: 0, z: 0, directionX: 1, speed: 4 };

test("a changed setting frees the old textures only after the frame is submitted", async () => {
  const h = harness();
  h.frame({ enabled: true, waveSpeed: 5, emitters: [moving] });
  const first = api.field(h.device).surfaceView;
  h.frame({ enabled: true, waveSpeed: 2, emitters: [moving] });
  assert.notEqual(api.field(h.device).surfaceView, first);
  assert.deepEqual(h.work.destroyed, [], "this frame may already read the old textures");
  await h.submit();
  assert.ok(h.work.destroyed.includes("water-wakes-surface"));
});

test("the same settings in another key order keep the simulation", () => {
  const h = harness();
  h.frame({ enabled: true, waveSpeed: 2, damping: 1, caustics: { depth: 2, intensity: 1 }, emitters: [moving] });
  const first = api.field(h.device).surfaceView;
  h.frame({ caustics: { intensity: 1, depth: 2 }, damping: 1, waveSpeed: 2, enabled: true, emitters: [moving] });
  assert.equal(api.field(h.device).surfaceView, first);
});

test("the wave phase runs on smoothly when the speed changes", () => {
  const h = harness();
  const setting = (speed: number) => ({ enabled: true, emitters: [{ ...moving, speed }] });
  for (let i = 0; i < 3600; i++) h.frame(setting(3));
  let previous = h.work.emitters.at(-1)![4];
  for (let i = 1; i <= 60; i++) {
    const speed = 3 + i * 0.05;
    h.frame(setting(speed));
    const phase = h.work.emitters.at(-1)![4];
    const advance = (phase - previous + 4 * Math.PI) % (2 * Math.PI);
    assert.ok(Math.abs(advance - speed * 1.4 / 60) < 1e-3, `frame ${i}: the phase advanced ${advance}, not ${speed * 1.4 / 60}`);
    previous = phase;
  }
});

test("a node is found where its skin or its baked vertices are", () => {
  const h = harness();
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const rootAt = (x: number) => identity.map((v, i) => i === 12 ? x : v);
  const setting = { enabled: true, emitters: [{ nodeId: "rigged" }, { nodeId: "baked" }] };
  const place = (x: number) => {
    h.bundle.meshObjects = [
      { id: "rigged/part", modelMatrix: identity, skin: { rootTransform: rootAt(x) }, bounds: { minX: -1, maxX: 1, minZ: -1, maxZ: 1 } },
      { id: "baked/part", modelMatrix: identity, bounds: { minX: x - 1, maxX: x + 1, minZ: 4, maxZ: 6 } },
    ];
  };
  place(1); h.frame(setting);
  place(1.1); h.frame(setting);
  assert.equal(h.work.emitters.at(-1)!.length, 2 * 8, "both nodes move");
});

test("a small window keeps real time on a 30 Hz display", () => {
  for (const [worldSize, hertz] of [[3, 30], [3, 60], [8, 30]]) {
    const h = harness();
    const setting = { enabled: true, worldSize, emitters: [moving] };
    for (let i = 0; i < hertz; i++) h.frame(setting, 1 / hertz);
    const simulated = h.work.uniforms.at(-1)![11]; // the simulation clock
    assert.ok(Math.abs(simulated - 1) < 0.01, `WorldSize ${worldSize} at ${hertz} Hz simulated ${simulated} s of 1 s`);
  }
});

test("a slowly fading wake is kept until it has faded", () => {
  const h = harness();
  const setting = { enabled: true, foamDecay: 0.02, emitters: [{ nodeId: "body" }] };
  const place = (x: number) => { h.bundle.meshObjects = [{ id: "body", bounds: { minX: x, maxX: x, minZ: 0, maxZ: 0 } }]; };
  place(0); h.frame(setting);
  place(1); h.frame(setting);
  for (let i = 0; i < 600; i++) h.frame(setting, 0.1); // a minute at rest
  assert.equal(api.field(h.device).active, true, "foam at 0.02 per second is still strong");
  for (let i = 0; i < 3000; i++) h.frame(setting, 0.1);
  assert.equal(api.field(h.device).active, false);
});

test("origin rebases keep water-wake node poses, velocity tracks, and window centre continuous", () => {
  const h = harness();
  const setting = { enabled: true, worldSize: 64, emitters: [{ nodeId: "craft" }] };
  const registry = (root.__gosx_scene3d_node_poses = { craft: { x: 1000, z: -500, heading: 0, speed: 0 } } as Record<string, any>);
  // Frame 1 at worldOrigin (0, 0): establish pose without heading/speed so velocity comes from track delta.
  registry.craft = { x: 1000, z: -500 };
  h.bundle.worldOrigin = { x: 0, y: 0, z: 0 };
  h.frame(setting, 1 / 60);

  // Frame 2: shift origin by (+1024, -512) while the craft moves only +0.1 m in world Z.
  h.bundle.worldOrigin = { x: 1024, y: 0, z: -512 };
  registry.craft = { x: 1000, z: -499.9 };
  h.frame(setting, 1 / 60);

  const pose = wakeNodePose(h.bundle, "craft");
  if (!pose) throw new Error("expected node pose");
  assert.equal(pose.x, -24);
  assert.ok(Math.abs(pose.z - 12.1) < 1e-6, `expected local z 12.1, got ${pose.z}`);
  assert.equal(registry.craft.x, 1000, "global node pose registry stays in world coordinates");

  const emitters = h.work.emitters.at(-1)!;
  assert.equal(emitters.length, 8, "origin shift must not look like a teleport jump");
  assert.ok(Math.abs(emitters[2] - 0) < 1e-5 && Math.abs(emitters[3] - 1) < 1e-5, `expected +Z unit direction, got (${emitters[2]}, ${emitters[3]})`);
  const expectedPhase = 6.0 * (1 / 60) * 1.4;
  assert.ok(Math.abs(emitters[4] - expectedPhase) < 1e-3, `expected phase ~${expectedPhase}, got ${emitters[4]}`);
  assert.ok(Math.abs(emitters[5] - 1) < 1e-5, `expected full throttle strength 1, got ${emitters[5]}`);
  assert.ok(Math.abs(api.field(h.device).originX - (-24)) < 16, "wake window centre tracks shifted origin");
  assert.ok(Math.abs(api.field(h.device).originZ - 12) < 16, "wake window centre tracks shifted origin");
  delete root.__gosx_scene3d_node_poses;
});

test("shifting worldOrigin preserves the wake simulation grid without resetting shiftX/shiftZ", () => {
  const h = harness();
  const setting = { enabled: true, worldSize: 64, emitters: [{ nodeId: "boat" }] };
  const registry = (root.__gosx_scene3d_node_poses = { boat: { x: 10, z: -20, heading: 0, speed: 4 } } as Record<string, any>);
  h.bundle.worldOrigin = { x: 0, y: 0, z: 0 };
  h.frame(setting, 1 / 60);

  // Shift worldOrigin by (+512, -256) with the boat staying at the same world pose.
  h.bundle.worldOrigin = { x: 512, y: 0, z: -256 };
  h.frame(setting, 1 / 60);

  const uniforms = h.work.uniforms.at(-1)!;
  assert.equal(uniforms[12], 0, `expected shiftX 0 after pure origin rebase, got ${uniforms[12]}`);
  assert.equal(uniforms[13], 0, `expected shiftZ 0 after pure origin rebase, got ${uniforms[13]}`);
  delete registry.boat;
  delete root.__gosx_scene3d_node_poses;
});

test("water-wake grid survives null -> shifted -> null worldOrigin transitions", () => {
  const h = harness();
  const setting = { enabled: true, worldSize: 64, emitters: [{ nodeId: "craft" }] };
  const registry = (root.__gosx_scene3d_node_poses = { craft: { x: 10, z: -20, heading: 0, speed: 4 } } as Record<string, any>);

  h.bundle.worldOrigin = null;
  h.frame(setting, 1 / 60);

  h.bundle.worldOrigin = { x: 512, y: 0, z: -256 };
  h.frame(setting, 1 / 60);
  const shiftedUniforms = h.work.uniforms.at(-1)!;
  assert.equal(shiftedUniforms[12], 0, `expected shiftX 0 on null -> shifted, got ${shiftedUniforms[12]}`);
  assert.equal(shiftedUniforms[13], 0, `expected shiftZ 0 on null -> shifted, got ${shiftedUniforms[13]}`);

  h.bundle.worldOrigin = null;
  h.frame(setting, 1 / 60);
  const resetUniforms = h.work.uniforms.at(-1)!;
  assert.equal(resetUniforms[12], 0, `expected shiftX 0 on shifted -> null, got ${resetUniforms[12]}`);
  assert.equal(resetUniforms[13], 0, `expected shiftZ 0 on shifted -> null, got ${resetUniforms[13]}`);

  delete registry.craft;
  delete root.__gosx_scene3d_node_poses;
});

test("water-wake origin rebase still aligns field and controller while paused (delta === 0)", () => {
  const h = harness();
  const setting = { enabled: true, worldSize: 64, emitters: [{ nodeId: "craft" }] };
  const registry = (root.__gosx_scene3d_node_poses = { craft: { x: 10, z: -20, heading: 0, speed: 4 } } as Record<string, any>);

  h.bundle.worldOrigin = { x: 0, y: 0, z: 0 };
  h.frame(setting, 1 / 60);
  const beforeX = api.field(h.device).originX;
  const beforeZ = api.field(h.device).originZ;

  // Paused frame with an origin shift.
  h.bundle.worldOrigin = { x: 512, y: 0, z: -256 };
  h.frame(setting, 0);
  assert.equal(api.field(h.device).originX, beforeX - 512, "field originX shifted while paused");
  assert.equal(api.field(h.device).originZ, beforeZ + 256, "field originZ shifted while paused");

  // Resume stepping: shiftX/shiftZ must be 0 (not wiped).
  h.frame(setting, 1 / 60);
  const resumedUniforms = h.work.uniforms.at(-1)!;
  assert.equal(resumedUniforms[12], 0, `expected shiftX 0 after paused rebase, got ${resumedUniforms[12]}`);
  assert.equal(resumedUniforms[13], 0, `expected shiftZ 0 after paused rebase, got ${resumedUniforms[13]}`);

  delete registry.craft;
  delete root.__gosx_scene3d_node_poses;
});
