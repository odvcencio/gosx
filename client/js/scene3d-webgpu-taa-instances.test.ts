"use strict";
// WebGPU temporal anti-aliasing with scene.TAA.TrackInstances: an instanced
// mesh whose instance matrices change gets its own motion vectors from last
// frame's matrices, an unchanged one gets none, a blended mover marks the
// reactive mask where it is the visible surface, and with the option off the
// frame's commands are the ones TAA always recorded.
const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");

// A stub keeps the descriptor that made it.
interface StubResource { kind: string; desc: { label?: string }; size?: unknown; destroyed?: boolean; createView(): { kind: string }; destroy(): void }
interface BufferWrite { buffer: StubResource; offset: number; data: number[] }
type LoggedCommand = [name: string, ...details: (string | number | undefined)[]];
interface InstancedMesh { id: string; count: number; matrices: Float32Array; blend: string }
interface TemporalAA {
  prepare(effects: object[], postProcessing: boolean, samples: number): void;
  beginFrame(effects: object[], frame: object): void;
  resolve(encoder: ReturnType<typeof stubEncoder>, effects: object[], frame: object): void;
  velocityView(): object | null;
  stats(): { taaInstancedVelocityDraws: number; taaUntrackedMovers: number };
}
interface TAAReadback { format: string; data: ArrayLike<number>; channels: { a: string } }

function extract(file: string, name: string) {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  const start = source.indexOf("function " + name + "(");
  return source.slice(start, source.indexOf("\n  }\n", start) + 4);
}

const pageSwitches: import("node:vm").Context = {};
function loadTAA(): { wgpuCreateTemporalAA(host: () => object): TemporalAA } {
  const source = ["taau-wgpu.ts", "taa-wgpu.ts"].map((file) => fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", file), "utf8")).join("\n");
  const cameraSource = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "temporal-camera.ts"), "utf8");
  const context: import("node:vm").Context = { GPUTextureUsage: { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4, COPY_SRC: 1 }, GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8, VERTEX: 32, MAP_READ: 1 }, GPUMapMode: { READ: 1 }, window: pageSwitches, setTimeout: (fn: () => void) => fn(), GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 }, Float32Array, Math, JSON, Map, Set, Array, Number, Object };
  vm.createContext(context);
  vm.runInContext([
    "function sceneNumber(v, f) { const n = Number(v); return Number.isFinite(n) ? n : f; }",
    "function wgpuCreateValidatedPipeline(device, kind, desc) { return { desc }; }",
    "function wgpuRequirePipeline(p) { if (window.pending && window.pending === p.desc.label) throw new Error('pending'); return p; }",
    "var WGSL_FRAME_STRUCTS = '', WGSL_POINTS_UNIFORM_FIELDS = '', WGSL_POINTS_SHADE = '';",
    extract("bootstrap-src/11-scene-math.ts", "sceneMat4MultiplyInto"),
    ts.transpileModule(cameraSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    "globalThis.taa = { wgpuCreateTemporalAA };",
  ].join("\n"), context);
  return context.taa;
}

const api = loadTAA();
const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function stubDevice(writes: BufferWrite[], modules: GPUShaderModuleDescriptor[]) {
  const object = (kind: string) => (desc: { label?: string; size?: unknown }): StubResource => ({ kind, desc, size: desc.size, createView: () => ({ kind: kind + "-view" }), destroy() { this.destroyed = true; } });
  return checkGPUBindings({
    createTexture: object("texture"), createBuffer: (desc: GPUBufferDescriptor) => Object.assign(object("buffer")(desc), { mapAsync: () => Promise.resolve(), getMappedRange: () => new ArrayBuffer(desc.size), unmap() {} }), createBindGroup: object("group"),
    createBindGroupLayout: object("layout"), createPipelineLayout: object("pipelineLayout"),
    createShaderModule: (desc: GPUShaderModuleDescriptor) => { modules.push(desc); return object("module")(desc); },
    queue: { writeBuffer: (buffer: StubResource, offset: number, data: Float32Array) => writes.push({ buffer, offset, data: Array.from(data) }) },
  });
}

function stubPass(log: LoggedCommand[]) {
  return {
    setPipeline(pipeline: { desc: { label: string } }) { log.push(["pipeline", pipeline && pipeline.desc && pipeline.desc.label]); },
    setBindGroup(slot: number) { log.push(["group", slot]); },
    setVertexBuffer(slot: number, buffer: { tag?: string; desc?: { label?: string } }) { log.push(["vertex", slot, buffer && buffer.tag || buffer && buffer.desc && buffer.desc.label]); },
    draw(n: number, i?: number) { log.push(["draw", n, i]); }, drawIndexed(n: number) { log.push(["drawIndexed", n]); }, end() { log.push(["end"]); },
  };
}

function stubEncoder(log: LoggedCommand[]) {
  return { beginRenderPass: (desc: { label: string }) => { log.push(["pass", desc.label]); return stubPass(log); }, copyBufferToBuffer() {}, copyTextureToBuffer(source: object, dest: { bytesPerRow: number }, size: { width: number; height: number }) { log.push(["copyTextureToBuffer", size.width, size.height, dest.bytesPerRow]); } };
}

// scene: one instanced mesh whose matrices the test changes between frames.
function scene({ trackInstances = true, blend = "opaque", motionBlur = false, taa = true, velocityOnly = false, reactiveMask = false } = {}) {
  const writes: BufferWrite[] = [], log: LoggedCommand[] = [], modules: GPUShaderModuleDescriptor[] = [], mount: { __gosxScene3DWebGPUTAAReadback?: TAAReadback } = {};
  const device = stubDevice(writes, modules);
  const mesh: InstancedMesh = { id: "ball", count: 2, matrices: new Float32Array(32), blend };
  for (let i = 0; i < 2; i++) { mesh.matrices.set(identity(), i * 16); mesh.matrices[i * 16 + 12] = i * 3; }
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), frameLayout: {}, materialLayout: {}, pointsLayout: {}, pointsVertex: {},
    previousSkin: () => null, skinRecord: () => null, bindPositions: () => true, bindIndices: () => 0, canvas: () => ({ parentNode: mount }),
    instanced: { count: (m: InstancedMesh) => m.count, data: (m: InstancedMesh, n: number) => m.matrices.subarray(0, n * 16), geometry: () => ({ vertexCount: 36, positions: [] }), positions: () => ({ tag: "positions" }) },
  }));
  const effects = [
    ...(motionBlur ? [{ kind: "motionBlur", trackInstances: velocityOnly && trackInstances }] : []),
    ...(taa ? [{ kind: "taa", trackInstances, reactiveMask: reactiveMask && pageSwitches.__gosx_scene3d_taau_wgpu_api.drawReactiveMeshes }] : []),
  ];
  const projection = new Float32Array(32);
  projection.set([1.2, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -0.5, -1, 0, 0, -0.05, 0], 16);
  let now = 0;
  const step = () => {
    log.length = 0;
    const frame = { postProcessing: true, perspective: true, width: 320, height: 180, samples: 1, view: identity(), projection, projectionOffset: 16, viewProjection: identity(), now: now };
    now += 16;
    temporal.beginFrame(effects, frame);
    temporal.resolve(stubEncoder(log), effects, { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: [], instancedDrawList: { opaque: blend === "opaque" ? [mesh] : [], alpha: blend === "alpha" ? [mesh] : [], additive: [] }, particles: [], frameGroup: {}, bundle: {}, drawList: { alpha: [{ retainedGeometry: {}, modelMatrix: identity(), vertexCount: 12 }], additive: [] } });
    return log.map((entry) => entry.join(":"));
  };
  return { mesh, temporal, step, writes, log, modules, projection, mount };
}

const instancedDraws = (lines: string[]) => lines.filter((line) => line.startsWith("draw:36:"));

test("a moved instanced mesh issues one instanced velocity draw whose previous buffer holds last frame's matrices", () => {
  const s = scene();
  for (let i = 0; i < 3; i++) s.step(); // history exists, matrices unchanged
  const last = Array.from(s.mesh.matrices);
  s.mesh.matrices[12] += 0.25; s.mesh.matrices[28] -= 0.5;
  s.writes.length = 0;
  const lines = s.step();
  assert.deepEqual(instancedDraws(lines), ["draw:36:2"], "one draw, both instances");
  assert.ok(lines.includes("pipeline:gosx-taa-velocity-instanced"));
  const previous = s.writes.find((w) => w.buffer.desc && w.buffer.desc.label === "gosx-taa-previous-instances");
  assert.ok(previous, "last frame's matrices are uploaded to the buffer the pass owns");
  assert.deepEqual(previous.data, last, "and they are last frame's, not this frame's");
  assert.equal(s.temporal.stats().taaInstancedVelocityDraws, 1);
  assert.equal(s.temporal.stats().taaUntrackedMovers, 0);
});

test("an unchanged instanced mesh issues no velocity draw and uploads nothing", () => {
  const s = scene();
  for (let i = 0; i < 3; i++) s.step();
  s.writes.length = 0;
  const lines = s.step();
  assert.deepEqual(instancedDraws(lines), []);
  assert.ok(!s.writes.some((w) => w.buffer.desc && w.buffer.desc.label === "gosx-taa-previous-instances"));
  assert.equal(s.temporal.stats().taaInstancedVelocityDraws, 0);
});

test("slots added by a count change get camera-only motion: their previous matrix is their current one", () => {
  const s = scene();
  for (let i = 0; i < 3; i++) s.step();
  const grown = new Float32Array(48);
  grown.set(s.mesh.matrices, 0); grown.set(identity(), 32); grown[44] = 9;
  s.mesh.matrices = grown; s.mesh.count = 3;
  s.writes.length = 0;
  s.step();
  const previous = s.writes.find((w) => w.buffer.desc && w.buffer.desc.label === "gosx-taa-previous-instances")!;
  assert.deepEqual(previous.data.slice(0, 32), Array.from(grown.slice(0, 32)), "the old slots keep last frame's matrices");
  assert.deepEqual(previous.data.slice(32), Array.from(grown.slice(32)), "the new slot is its own previous");
});

test("a blended mover writes the reactive mask where the scene depth lets it, and no velocity", () => {
  const s = scene({ blend: "alpha" });
  for (let i = 0; i < 3; i++) s.step();
  s.mesh.matrices[12] += 0.25;
  const lines = s.step();
  assert.ok(lines.includes("pipeline:gosx-taa-instanced-mask"), "the mask pipeline draws it");
  assert.ok(!lines.includes("pipeline:gosx-taa-velocity-instanced"), "a blended mover does not write a vector");
  assert.ok(lines.includes("group:1"), "the scene depth is bound for the mask's depth test");
  const mask = s.modules.find((m) => m.label === "taa-instanced-mask")!;
  assert.match(mask.code, /fragCoord\.z > textureLoad\(sceneDepth/, "an occluded mover discards its pixels");
  assert.match(mask.code, /return vec4f\(0\.0, 0\.0, 0\.0, 2\.0\)/, "a visible one writes the reactive value the resolve reads");
});

test("ReactiveMask marks blended meshes reactive, and only when it is set", () => {
  for (const reactiveMask of [false, true]) {
    const s = scene({ reactiveMask });
    for (let i = 0; i < 3; i++) s.step();
    assert.equal(s.step().includes("draw:12:"), reactiveMask, "reactiveMask " + reactiveMask);
  }
});

// An open pass locks the frame's encoder, so nothing the frame recorded could be submitted.
test("a mask pipeline that is still compiling leaves no pass open", () => {
  const s = scene({ reactiveMask: true });
  for (let i = 0; i < 3; i++) s.step();
  Object.assign(pageSwitches, { pending: "gosx-taa-instanced-mask" });
  assert.throws(() => s.step(), /pending/);
  Object.assign(pageSwitches, { pending: "" });
  assert.equal(s.log.at(-1)![0], "end");
});

test("prepare asks for the ReactiveMask pipeline with the others", () => {
  const s = scene({ reactiveMask: true });
  s.temporal.prepare([{ kind: "motionBlur", reactiveMask: true }], true, 1);
  assert.ok(s.modules.some((m) => m.label === "taa-instanced-mask"));
});

test("with TrackInstances off the frame's commands are the ones TAA always recorded", () => {
  const withMesh = scene({ trackInstances: false }), without = scene({ trackInstances: false });
  without.mesh.count = 0;
  for (let i = 0; i < 3; i++) { withMesh.step(); without.step(); }
  withMesh.mesh.matrices[12] += 0.25;
  const a = withMesh.step(), b = without.step();
  assert.deepEqual(a, b, "a moved instanced mesh changes no command");
  assert.equal(withMesh.temporal.stats().taaInstancedVelocityDraws, 0);
  assert.equal(withMesh.temporal.stats().taaUntrackedMovers, 1, "and the page can see that it moved untracked");
});

test("a blended mover's mask is drawn with the jittered view-projection the scene depth was drawn with", () => {
  const s = scene({ blend: "alpha" });
  for (let i = 0; i < 3; i++) s.step();
  s.mesh.matrices[12] += 0.25;
  s.writes.length = 0;
  s.step();
  const write = s.writes.find((w) => w.buffer.desc && w.buffer.desc.label === "gosx-taa-instanced-movers")!;
  const jittered = Array.from(s.projection.subarray(16, 32)); // the view is the identity, so the view-projection is the jittered projection
  assert.deepEqual(write.data.slice(0, 16), jittered, "the mask uses the jittered matrix");
  assert.notDeepEqual(write.data.slice(0, 16), Array.from(identity()), "and that is not the unjittered one");
});

test("the velocity readback is absent from the frame's commands while its switch is off, and one copy when a page asks", async () => {
  const off = scene();
  for (let i = 0; i < 3; i++) off.step();
  assert.ok(!off.step().some((line) => line.startsWith("copyTextureToBuffer")), "no copy without the switch");
  assert.equal(off.mount.__gosxScene3DWebGPUTAAReadback, undefined);
  const on = scene();
  for (let i = 0; i < 3; i++) on.step();
  pageSwitches.__gosx_scene3d_webgpu_taa_readback = true;
  const lines = on.step();
  assert.deepEqual(lines.filter((line) => line.startsWith("copyTextureToBuffer")), ["copyTextureToBuffer:320:180:2560"], "one copy of the whole target, rows padded to 256 bytes");
  assert.equal(pageSwitches.__gosx_scene3d_webgpu_taa_readback, false, "the switch clears itself: one frame");
  assert.ok(!on.step().some((line) => line.startsWith("copyTextureToBuffer")), "and the next frame copies nothing");
  await new Promise((resolve) => setImmediate(resolve));
  const result = on.mount.__gosxScene3DWebGPUTAAReadback!;
  assert.equal(result.format, "rgba16float");
  assert.equal(result.data.length, 320 * 180 * 4);
  assert.match(result.channels.a, /reactive mask/, "the result says what each channel means");
});

test("motion blur receives a moving opaque instance's velocity when TAA tracks it", () => {
  for (const options of [
    { taa: true, trackInstances: true },
    { taa: true, trackInstances: false },
    { taa: false, trackInstances: true },
  ]) {
    const s = scene({ ...options, motionBlur: true });
    s.step();
    s.step();
    s.mesh.matrices[12] += 0.25;
    const commands = s.step();
    assert.ok(s.temporal.velocityView(), "motion blur reads the velocity attachment");
    const tracked = options.taa && options.trackInstances;
    assert.equal(commands.includes("pipeline:gosx-taa-velocity-instanced"), tracked);
    assert.equal(s.temporal.stats().taaInstancedVelocityDraws, tracked ? 1 : 0);
    assert.equal(instancedDraws(commands).length, tracked ? 1 : 0);
  }
});

test("the upscaler's velocity-only pass tracks an opaque mover without accumulating TAA history", () => {
  for (const trackInstances of [true, false]) {
    const s = scene({ trackInstances, taa: false, motionBlur: true, velocityOnly: true });
    s.step();
    s.step();
    s.mesh.matrices[12] += 0.25;
    const commands = s.step();
    assert.equal(instancedDraws(commands).length, trackInstances ? 1 : 0);
    assert.equal(commands.includes("pipeline:gosx-taa-velocity-instanced"), trackInstances);
    assert.ok(!commands.some(c => c.startsWith("pass:gosx-taa-resolve")));
    assert.ok(s.temporal.velocityView());
  }
});

// An automatic batch stands for ordinary meshes, which get motion vectors
// without TrackInstances. Its slots move as objects enter and leave the view.
test("a batch of ordinary meshes is tracked by object id with TrackInstances off", () => {
  const s = scene({ trackInstances: false });
  const at = (...xs: number[]) => { const m = new Float32Array(xs.length * 16); xs.forEach((x, i) => { m.set(identity(), i * 16); m[i * 16 + 12] = x; }); return m; };
  const place = (ids: string[], xs: number[]) => Object.assign(s.mesh, { _gosxObjectBatch: true, sourceObjectIds: ids, count: ids.length, matrices: at(...xs) });
  place(["a", "b", "c"], [0, 3, 6]);
  for (let i = 0; i < 3; i++) s.step();
  place(["c", "b"], [6, 3]);
  assert.deepEqual(instancedDraws(s.step()), [], "the same objects in other slots have not moved");
  place(["b", "c"], [3, 7]);
  s.writes.length = 0;
  assert.deepEqual(instancedDraws(s.step()), ["draw:36:2"]);
  const previous = s.writes.find((w) => w.buffer.desc && w.buffer.desc.label === "gosx-taa-previous-instances")!;
  assert.deepEqual([previous.data[12], previous.data[28]], [3, 6], "each object's own last place");
  assert.equal(s.temporal.stats().taaUntrackedMovers, 0);
});
