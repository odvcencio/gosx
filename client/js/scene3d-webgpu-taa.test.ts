"use strict";
// WebGPU temporal anti-aliasing: jitter, history lifetime, motion vectors for
// moving meshes, the particle and water reactive masks, and the FXAA fallback.
const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");
const { createBoardWebGPUHarness, makePointsBundle, flushAsyncWork } = require("./runtime-test-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");

type VMContext = import("node:vm").Context;
type FakeGPUBindingResource = import("./runtime-test-harness.ts").FakeGPUBindingResource;
type FakeGPUTextureView = import("./runtime-test-harness.ts").FakeGPUTextureView;
interface PostStats extends Partial<import("./runtime-test-harness.ts").WebGPUFrameStats> { postSSAOPasses?: number; executedPasses?: string[] }
// A stub keeps the descriptor that made it.
interface StubDescriptor { label?: string; size?: number; usage?: number; format?: string; sampleCount?: number }
interface StubResource<Descriptor = StubDescriptor> {
  kind: string; desc: Descriptor; size?: number; destroyed?: boolean;
  createView(): object;
  destroy(): void;
}
interface StubBinding { binding: number; resource: object }
interface StubGroupDescriptor extends StubDescriptor { layout: StubResource; entries: StubBinding[] }
interface StubPassDescriptor { label: string; colorAttachments: { view: object }[] }
type StubDevice = ReturnType<typeof stubDevice>;
type LoggedCommand = [name: string, ...details: unknown[]];
interface HistorySlot { color: object; confidence: object; previousConfidence: object }

interface Skin { count: number; outputBuffer: { size: number } }
interface SkinOwner { id: string; _gosxTAAPreviousSkin?: StubResource }
interface TAAObject extends SkinOwner {
  skinned?: boolean; retainedGeometry?: boolean; resourceOwner?: SkinOwner; modelMatrix: Float32Array; vertexCount: number;
}
interface TAAResources {
  device: StubDevice; linearSampler: object;
  materialGroup(): object;
  previousSkin(obj: TAAObject): StubResource | null;
  skinRecord(obj: TAAObject): Skin | null;
  bindPositions(pass: ReturnType<typeof stubPass>, slot: number): boolean;
  bindIndices(): number;
}
interface TAAEffect { kind: string }
interface TemporalAA {
  beginFrame(effects: TAAEffect[], frame: object): boolean;
  selectDepthView(main: object): object;
  capturePreviousSkins(encoder: ReturnType<typeof stubEncoder>, objects: TAAObject[]): void;
  resolve(encoder: ReturnType<typeof stubEncoder>, effects: TAAEffect[], frame: object): TAAEffect[];
  stats(): { taaMovers: number; taaResets: number };
}
interface TAAFunctions {
  wgpuCreateTemporalAA(resources: () => TAAResources): TemporalAA;
  sceneWebGPUTAAJitter(projection: Float32Array, offset: number, width: number, height: number, index: number): [u: number, v: number];
  sceneWebGPUInvertMat4(m: Float32Array, out: Float32Array): boolean;
  sceneWebGPUTAAWaterRegions(bundle: object, out: Float32Array, offset: number): void;
}

function extract(file: string, name: string) {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  const start = source.indexOf("function " + name + "(");
  return source.slice(start, source.indexOf("\n  }\n", start) + 4);
}

function loadTAA(): TAAFunctions {
  const source = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "taa-wgpu.ts"), "utf8");
  const cameraSource = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "temporal-camera.ts"), "utf8");
  const context: VMContext = { GPUTextureUsage: { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 }, GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8, VERTEX: 32 }, GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 }, Float32Array, Math, JSON, Map, Set };
  vm.createContext(context);
  vm.runInContext([
    "function sceneNumber(v, f) { const n = Number(v); return Number.isFinite(n) ? n : f; }",
    "function wgpuCreateValidatedPipeline(device, kind, desc) { return { desc }; }",
    "function wgpuRequirePipeline(p) { return p; }",
    "var WGSL_FRAME_STRUCTS = '', WGSL_POINTS_UNIFORM_FIELDS = '', WGSL_POINTS_SHADE = '';",
    extract("bootstrap-src/11-scene-math.ts", "sceneMat4MultiplyInto"),
    ts.transpileModule(cameraSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    "globalThis.taa = { wgpuCreateTemporalAA, sceneWebGPUTAAJitter, sceneWebGPUInvertMat4, sceneWebGPUTAAWaterRegions };",
  ].join("\n"), context);
  return context.taa;
}

const api = loadTAA();

function stubDevice() {
  const writes: { buffer: StubResource; offset: number; length: number }[] = [];
  const object = <Descriptor extends StubDescriptor = StubDescriptor>(kind: string) => (desc: Descriptor): StubResource<Descriptor> => ({ kind, desc, size: desc.size, createView: () => ({ kind: kind + "-view" }), destroy() { this.destroyed = true; } });
  return checkGPUBindings({
    writes,
    createTexture: object("texture"), createBuffer: object("buffer"), createBindGroup: object<StubGroupDescriptor>("group"),
    createBindGroupLayout: object("layout"), createPipelineLayout: object("pipelineLayout"), createShaderModule: object("module"),
    queue: { writeBuffer: (buffer: StubResource, offset: number, data: Float32Array) => writes.push({ buffer, offset, length: data.length }) },
  });
}

function stubPass(log: LoggedCommand[]) {
  return { setPipeline() {}, setBindGroup() {}, setVertexBuffer(slot: number, buffer: object, offset?: number, size?: number) { log.push(["vertex", slot, buffer, offset, size]); },
    draw(n: number, i?: number) { log.push(["draw", n, i]); }, drawIndexed(n: number) { log.push(["drawIndexed", n]); }, end() {} };
}

function stubEncoder(log: LoggedCommand[]) {
  return { beginRenderPass: (desc: StubPassDescriptor) => { log.push(["pass", desc.label]); return stubPass(log); }, copyBufferToBuffer: (...args: unknown[]) => log.push(["copy", ...args.slice(1)]) };
}

const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

test("jitter moves the image by the returned uv offset and leaves depth alone", () => {
  const projection = new Float32Array(32);
  projection.set([1.2, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -0.5, -1, 0, 0, -0.05, 0], 16);
  const before = projection.slice();
  const [ux, uy] = api.sceneWebGPUTAAJitter(projection, 16, 320, 180, 0);
  // A point straight ahead at view z = -4: clip w = 4.
  const clipBefore = [before[16 + 8] * -4 + before[16 + 12], before[16 + 9] * -4 + before[16 + 13], 4];
  const clipAfter = [projection[16 + 8] * -4 + projection[16 + 12], projection[16 + 9] * -4 + projection[16 + 13], 4];
  const uvShift = [(clipAfter[0] - clipBefore[0]) / 4 * 0.5, -(clipAfter[1] - clipBefore[1]) / 4 * 0.5];
  assert.ok(Math.abs(uvShift[0] - ux) < 1e-9 && Math.abs(uvShift[1] - uy) < 1e-9);
  assert.ok(Math.abs(ux) <= 0.5 / 320 && Math.abs(uy) <= 0.5 / 180, "jitter stays inside one pixel");
  assert.deepEqual(Array.from(projection.slice(16 + 2, 16 + 3)), Array.from(before.slice(16 + 2, 16 + 3)), "depth row unchanged");
});

test("the matrix inverse round-trips a view-projection", () => {
  const m = new Float32Array([1.2, 0.1, 0, 0, -0.1, 1.6, 0.2, 0, 0, 0.3, -0.5, -1, 0.4, -0.2, -0.05, 0.1]);
  const inv = new Float32Array(16);
  assert.equal(api.sceneWebGPUInvertMat4(m, inv), true);
  const product = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) product[c * 4 + r] += m[k * 4 + r] * inv[c * 4 + k];
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(product[i] - (i % 5 === 0 ? 1 : 0)) < 1e-4, `entry ${i}: ${product[i]}`);
});

test("water regions pack the ocean band and up to four pools", () => {
  const out = new Float32Array(24);
  api.sceneWebGPUTAAWaterRegions({ environment: { ocean: { level: 2, waveHeight: 1 } }, waterSystems: [{ poolWidth: 3, poolLength: 4, poolHeight: 1 }] }, out, 0);
  assert.deepEqual(Array.from(out.slice(0, 3)), [2, 0.75, 1]);
  assert.deepEqual(Array.from(out.slice(4, 8)).map((v) => Math.round(v * 100) / 100), [3, 4, 0.22, 1]);
  assert.equal(out[11], 0, "absent pools are off");
});

function frame(view: Float32Array, extra: object = {}) {
  const projection = new Float32Array(32);
  projection.set([1.2, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -0.5, -1, 0, 0, -0.05, 0], 16);
  return Object.assign({ postProcessing: true, perspective: true, width: 320, height: 180, samples: 1, view, projection, projectionOffset: 16, viewProjection: identity(), now: 0 }, extra);
}

test("a moving retained mesh and a skinned mesh draw motion vectors; still meshes do not", () => {
  const device = stubDevice(), log: LoggedCommand[] = [];
  const skin = { count: 900, outputBuffer: { size: 960 * 40 } }, positions = { tag: "positions" };
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), previousSkin: (obj) => obj._gosxTAAPreviousSkin || null,
    skinRecord: (obj) => obj.skinned ? skin : null,
    bindPositions: (pass, slot) => { pass.setVertexBuffer(slot, positions); return true; }, bindIndices: () => 36,
  }));
  const moving = { id: "crate", retainedGeometry: true, modelMatrix: identity(), vertexCount: 24 };
  const still = { id: "wall", retainedGeometry: true, modelMatrix: identity(), vertexCount: 24 };
  const hero: TAAObject = { id: "hero", skinned: true, retainedGeometry: true, modelMatrix: identity(), vertexCount: 900 };
  const effects = [{ kind: "taa" }];
  const resolveFrame = { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: [moving, still, hero], particles: [], frameGroup: {}, bundle: {} };
  for (let i = 0; i < 3; i++) {
    log.length = 0;
    temporal.beginFrame(effects, frame(identity(), { now: i * 16 }));
    temporal.capturePreviousSkins(stubEncoder(log), resolveFrame.objects);
    if (i === 2) moving.modelMatrix[12] += 0.25;
    const chain = temporal.resolve(stubEncoder(log), effects, resolveFrame);
    if (i === 0) assert.deepEqual(chain, effects, "the first frame keeps the FXAA fallback");
    if (i > 0) assert.deepEqual(chain, [], "a frame with history drops taa from the post chain");
  }
  assert.equal(temporal.stats().taaMovers, 2, "the moved crate and the skinned hero draw; the wall reprojects by camera");
  assert.deepEqual(log.filter((entry) => entry[0] === "copy").map((entry) => entry[4]), [900 * 12], "only the drawn positions are copied for the next frame");
  assert.ok(log.some((entry) => entry[0] === "vertex" && entry[1] === 1 && entry[2] === hero._gosxTAAPreviousSkin && entry[3] === 0 && entry[4] === 900 * 12), "the hero's previous positions feed slot 1");
  assert.deepEqual(log.filter((entry) => entry[0] === "pass").map((entry) => entry[1]), ["gosx-taa-velocity", "gosx-taa-resolve", "gosx-taa-copy"]);
});

test("a skinned mesh keeps one previous-skin copy on its owner while its draw record is rebuilt each frame", () => {
  const made: StubResource[] = [];
  const sized = () => {
    const device = stubDevice(), create = device.createBuffer;
    device.createBuffer = (desc) => { const buffer = create(desc); buffer.size = desc.size; made.push(buffer); return buffer; };
    return device;
  };
  let device = sized();
  const skin = { count: 900, outputBuffer: { size: 960 * 40 } }, owner: SkinOwner = { id: "runner" };
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), previousSkin: (obj) => (obj.resourceOwner || obj)._gosxTAAPreviousSkin || null,
    skinRecord: (obj) => obj.skinned ? skin : null, bindPositions: () => true, bindIndices: () => 0,
  }));
  const effects = [{ kind: "taa" }];
  const copies = () => made.filter((buffer) => buffer.desc && buffer.desc.label === "gosx-taa-previous-skin");
  const step = (i: number, vertexCount = skin.count, viewCulled = false) => {
    // The scene hands the renderer a new draw record for the same owner every frame.
    const record = { id: "runner", skinned: true, resourceOwner: owner, modelMatrix: identity(), vertexCount, viewCulled };
    const log: LoggedCommand[] = [], encoder = stubEncoder(log);
    temporal.beginFrame(effects, frame(identity(), { now: i * 16 }));
    temporal.capturePreviousSkins(encoder, [record]);
    skin.count = vertexCount;
    temporal.resolve(encoder, effects, { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: [record], particles: [], frameGroup: {}, bundle: {} });
    return log;
  };
  for (let i = 0; i < 4; i++) step(i);
  assert.equal(copies().length, 1, "one previous-skin buffer for the owner, not one per frame");
  assert.strictEqual(owner._gosxTAAPreviousSkin, copies()[0]);

  const resized = step(4, 933);
  assert.ok(resized.some((entry) => entry[0] === "vertex" && entry[1] === 1 && entry[2] === skin.outputBuffer && entry[4] === 933 * 12), "resized geometry uses current positions for missing history");
  step(5);
  assert.equal(copies().length, 2);
  assert.equal(copies()[1].size, 933 * 12);
  assert.equal(copies()[0].destroyed, true, "the replaced history buffer is released");
  assert.ok(!step(6, 933, true).some((entry) => entry[0] === "copy"), "culled meshes skip the history copy");

  device = sized();
  step(7);
  assert.equal(copies().length, 3, "a new device gets its own previous-skin buffer");
  assert.strictEqual(owner._gosxTAAPreviousSkin, copies()[2]);
});

test("a resized skin output survives until the encoding frame has submitted", async () => {
  const passes = "../runtime/scene3d/webgpu-mesh-buffers.ts";
  const functions = extract(passes, "webGPUElioEnsureOutputBuffer");
  const context: VMContext = {
    GPUBufferUsage: { STORAGE: 128, VERTEX: 32, COPY_DST: 8, COPY_SRC: 4 }, queueMicrotask,
    wgpuTrackedBufferSize: (buffer: StubResource) => buffer.size,
    wgpuCreateTrackedBuffer(mesh: { pointsEntryGPUBuffers: Set<StubResource> }, device: StubDevice, usage: number, size: number) {
      const buffer = device.createBuffer({ usage, size });
      mesh.pointsEntryGPUBuffers.add(buffer);
      return buffer;
    },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);

  const device = stubDevice(), mesh = { pointsEntryGPUBuffers: new Set<StubResource>() }, record = {};
  const copySource: StubResource = context.webGPUElioEnsureOutputBuffer(mesh, device, record, 64);
  const grown: StubResource = context.webGPUElioEnsureOutputBuffer(mesh, device, record, 128);
  assert.notStrictEqual(grown, copySource);
  assert.ok(!copySource.destroyed, "the frame can still submit a copy from the old output");
  await new Promise<void>(queueMicrotask);
  assert.equal(copySource.destroyed, true);
  assert.ok(!mesh.pointsEntryGPUBuffers.has(copySource));
  assert.ok(!grown.destroyed && mesh.pointsEntryGPUBuffers.has(grown));
});

test("history resets on a camera cut, a resize and a long gap", () => {
  const device = stubDevice();
  const temporal = api.wgpuCreateTemporalAA(() => ({ device, linearSampler: {}, materialGroup: () => ({}), previousSkin: () => null, skinRecord: () => null, bindPositions: () => true, bindIndices: () => 0 }));
  const effects = [{ kind: "taa" }];
  const resolveFrame = { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: [], particles: [], frameGroup: {}, bundle: {} };
  const step = (view: Float32Array, extra: object) => { const valid = temporal.beginFrame(effects, frame(view, extra)); temporal.resolve(stubEncoder([]), effects, resolveFrame); return valid; };
  step(identity(), { now: 0 });
  assert.equal(step(identity(), { now: 16 }), true, "a steady camera keeps history");
  const moved = identity(); moved[12] = -5;
  assert.equal(step(moved, { now: 32 }), false, "a 5-unit jump is a cut");
  assert.equal(step(moved, { now: 48 }), true);
  assert.equal(step(moved, { now: 64, width: 640 }), false, "resize resets");
  assert.equal(step(moved, { now: 80, width: 640 }), true);
  assert.equal(step(moved, { now: 400, width: 640 }), false, "a 320 ms gap resets");
  assert.equal(temporal.stats().taaResets, 3);
});

test("color and confidence history rotate together with the previous depth", () => {
  const device = stubDevice(), depths: StubResource[] = [], confidence: StubResource[] = [], slots: HistorySlot[] = [];
  const makeTexture = device.createTexture, makeGroup = device.createBindGroup;
  device.createTexture = (desc) => {
    const texture = makeTexture(desc);
    if (desc.label === "gosx-taa-depth-history") depths.push(texture);
    if (desc.label === "gosx-taa-confidence") confidence.push(texture);
    return texture;
  };
  let bindings: StubBinding[];
  device.createBindGroup = (desc) => {
    if (desc.layout.desc.label === "gosx-taa-resolve") bindings = desc.entries;
    return makeGroup(desc);
  };
  const temporal = api.wgpuCreateTemporalAA(() => ({ device, linearSampler: {}, materialGroup: () => ({}), previousSkin: () => null, skinRecord: () => null, bindPositions: () => true, bindIndices: () => 0 }));
  const effects = [{ kind: "taa" }], main = {}, msaa = {};
  const step = (index: number, base: object, samples = 1) => {
    temporal.beginFrame(effects, frame(identity(), { now: index * 16, samples }));
    const depthView = temporal.selectDepthView(base);
    const encoder = stubEncoder([]), begin = encoder.beginRenderPass;
    let targets!: StubPassDescriptor["colorAttachments"];
    encoder.beginRenderPass = (desc) => {
      if (desc.label === "gosx-taa-resolve") targets = desc.colorAttachments;
      return begin(desc);
    };
    temporal.resolve(encoder, effects, { colorView: {}, colorFormat: "rgba16float", depthView, samples, objects: [], particles: [], frameGroup: {}, bundle: {} });
    assert.equal(targets.length, 2);
    slots.push({ color: targets[0].view, confidence: targets[1].view, previousConfidence: bindings.find((entry) => entry.binding === 7)!.resource });
    assert.strictEqual(bindings.find((entry) => entry.binding === 2)!.resource, depthView);
    return { depthView, previous: bindings.find((entry) => entry.binding === 6)!.resource };
  };
  assert.deepEqual(step(0, main), { depthView: main, previous: main });
  const second = step(1, main);
  assert.notStrictEqual(second.depthView, main);
  assert.strictEqual(second.previous, main);
  assert.deepEqual(step(2, main), { depthView: main, previous: second.depthView });
  assert.deepEqual(step(3, main), second);
  assert.equal(depths.length, 1);
  assert.deepEqual(confidence.map((texture) => texture.desc.format), ["r8unorm", "r8unorm"]);
  assert.notStrictEqual(slots[0].confidence, slots[1].confidence);
  for (let i = 1; i < slots.length; i++) {
    assert.strictEqual(slots[i].previousConfidence, slots[i - 1].confidence);
    assert.notStrictEqual(slots[i].confidence, slots[i].previousConfidence);
  }
  assert.deepEqual(slots[2], slots[0]);
  assert.deepEqual(step(4, msaa, 4), { depthView: msaa, previous: msaa });
  assert.equal(depths[0].destroyed, true);
  assert.notStrictEqual(step(5, msaa, 4).depthView, msaa);
  assert.equal(depths[1].desc.sampleCount, 4);
  temporal.beginFrame([{ kind: "motionBlur" }], frame(identity(), { now: 96, samples: 4 }));
  assert.equal(depths[1].destroyed, true);
  assert.ok(confidence.every((texture) => texture.destroyed), "motion blur alone releases confidence history");
  assert.strictEqual(temporal.selectDepthView(msaa), msaa);
});

test("WebGPU renders the temporal resolve once history exists and falls back to FXAA before", async () => {
  // Match the GPUTexture usage flags the graph checks on imported targets.
  const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device) {
    const create = device.createTexture.bind(device);
    device.createTexture = (desc) => Object.assign(create(desc), { usage: desc.usage });
  } });
  const canvas = h.canvas.getContext("webgpu")!;
  const acquire = canvas.getCurrentTexture.bind(canvas);
  canvas.getCurrentTexture = () => Object.assign(acquire(), { usage: h.env.context.GPUTextureUsage.RENDER_ATTACHMENT });
  try {
    const bundle = makePointsBundle({ id: "p", count: 1, positions: [0, 0, 0] });
    bundle.postEffects = [{ kind: "toneMapping" }, { kind: "taa", historyWeight: 0.9 }];
    bundle.computeParticles = [{ id: "dust", count: 8, emitter: { kind: "sphere", radius: 1, lifetime: 2 }, material: { blendMode: "additive", size: 0.2 } }];
    const labels = [];
    for (let i = 0; i < 4; i++) {
      const start = h.fake.state.renderPasses.length;
      h.renderer.render(bundle, { width: 320, height: 180 }, { nowMS: 1000 + i * 16 });
      await flushAsyncWork();
      labels.push(h.fake.state.renderPasses.slice(start).map((pass) => pass.descriptor && pass.descriptor.label).filter(Boolean));
    }
    const resolved = labels.findIndex((list) => list.includes("gosx-taa-resolve"));
    assert.ok(resolved >= 0, "a resolve pass runs: " + JSON.stringify(labels));
    const stats = h.mount.__gosxScene3DWebGPUStats!;
    assert.equal(stats.taaActive, 1);
    assert.equal(stats.taaHistoryValid, 1);
    const module = h.fake.state.shaderModules.find((m) => m.label === "taa-resolve")!;
    assert.match(module.code, /toYCoCg/);
    assert.match(module.code, /reactive \* 0\.85/);
    assert.ok(h.fake.state.writeBufferCalls.some((call) => call.offset === 64 && call.data && call.data.length! >= 16), "the jittered projection is re-uploaded");
    const maskPipeline = h.fake.state.renderPipelines.find((p) => p.desc && p.desc.label === "gosx-taa-particle-mask");
    assert.ok(maskPipeline, "particle mask pipeline is created");
    assert.equal(maskPipeline.desc.layout.desc!.bindGroupLayouts[1].desc.entries.length, 0, "particle mask uses an empty group(1) layout without material textures");
  } finally { h.renderer.dispose(); }
});

test("effects after the resolve read the depth of their own frame", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device) {
    const create = device.createTexture.bind(device);
    device.createTexture = (desc) => Object.assign(create(desc), { usage: desc.usage });
  } });
  const canvas = h.canvas.getContext("webgpu")!;
  const acquire = canvas.getCurrentTexture.bind(canvas);
  canvas.getCurrentTexture = () => Object.assign(acquire(), { usage: h.env.context.GPUTextureUsage.RENDER_ATTACHMENT });
  try {
    const bundle = makePointsBundle({ id: "p", count: 1, positions: [0, 0, 0] });
    bundle.postEffects = [{ kind: "taa" }, { kind: "contactShadows" }, { kind: "ssao" }, { kind: "dof" }, { kind: "toneMapping" }];
    const frames: { depth: FakeGPUTextureView, read: FakeGPUBindingResource[] }[] = [];
    for (let i = 0; i < 6; i++) {
      const start = h.fake.state.renderPasses.length;
      h.renderer.render(bundle, { width: 320, height: 180 }, { nowMS: 1000 + i * 16 });
      await flushAsyncWork();
      const passes = h.fake.state.renderPasses.slice(start);
      const resolve = passes.findIndex((pass) => pass.descriptor.label === "gosx-taa-resolve");
      frames.push({ depth: passes[0].descriptor.depthStencilAttachment!.view,
        read: passes.slice(resolve + 1).flatMap((pass) => pass.bindGroups.flatMap((bound) => bound.group.desc.entries.map((entry) => entry.resource))) });
    }
    const targets = new Set<FakeGPUBindingResource>(frames.map((frame) => frame.depth));
    assert.equal(targets.size, 2, "the frames alternate between two depth targets");
    frames.forEach(({ depth, read }, i) => {
      const depths = read.filter((view) => targets.has(view));
      assert.ok(depths.length >= 3, `frame ${i}: ${depths.length} effects read depth`);
      assert.ok(depths.every((view) => view === depth), `frame ${i} reads the depth of another frame`);
    });
  } finally { h.renderer.dispose(); }
});

test("occlusion and reflections listed before TAA join its history, those after it do not", async () => {
  const last = { ssao: "gosx-gtao-denoise", ssr: "gosx-ssr-resolve" };
  for (const kinds of [["ssao", "ssr", "taa", "toneMapping"], ["ssr", "taa", "ssao", "toneMapping"], ["taa", "ssao", "ssr", "toneMapping"], ["toneMapping", "ssao", "taa"], ["ssao", "ssr", "toneMapping"]]) {
    const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device) {
      const create = device.createTexture.bind(device);
      device.createTexture = (desc) => Object.assign(create(desc), { usage: desc.usage });
    } });
    const canvas = h.canvas.getContext("webgpu")!;
    const acquire = canvas.getCurrentTexture.bind(canvas);
    canvas.getCurrentTexture = () => Object.assign(acquire(), { usage: h.env.context.GPUTextureUsage.RENDER_ATTACHMENT });
    try {
      const bundle = makePointsBundle({ id: "p", count: 1, positions: [0, 0, 0] });
      bundle.postEffects = kinds.map((kind) => ({ kind }));
      let passes: typeof h.fake.state.renderPasses = [];
      for (let i = 0; i < 4; i++) {
        const start = h.fake.state.renderPasses.length;
        h.renderer.render(bundle, { width: 320, height: 180 }, { nowMS: 1000 + i * 16 });
        await flushAsyncWork();
        passes = h.fake.state.renderPasses.slice(start);
      }
      const at = (label: string) => passes.findIndex((pass) => pass.descriptor.label === label);
      const taa = kinds.indexOf("taa"), lead = kinds.findIndex((kind) => !(kind in last));
      for (const [kind, label] of Object.entries(last)) {
        assert.equal(passes.filter((pass) => pass.descriptor.label === label).length, kinds.includes(kind) ? 1 : 0, `${kinds}: ${kind} draws once`);
        if (taa >= 0 && kinds.includes(kind)) assert.equal(at(label) < at("gosx-taa-resolve"), kinds.indexOf(kind) < lead, `${kinds}: ${kind} against TAA`);
      }
      if (taa > 0 && lead > 0) {
        const drawn = passes[at(last[kinds[lead - 1] as keyof typeof last])].descriptor.colorAttachments[0].view;
        const read = passes[at("gosx-taa-resolve")].bindGroups.flatMap((bound) => bound.group.desc.entries.map((entry) => entry.resource));
        assert.ok(read.includes(drawn), `${kinds}: the resolve reads the picture with the effects`);
      }
      const stats: PostStats = h.mount.__gosxScene3DWebGPUStats!;
      assert.equal(stats.postSSAOPasses, 1);
      assert.equal(stats.postEffects, kinds.length - (taa < 0 ? 0 : 1), `${kinds}: TAA is counted on its own`);
      for (const kind of kinds) assert.equal(stats.executedPasses!.filter((name) => name === (kind === "taa" ? "taa" : "post-" + kind)).length, 1, `${kinds}: ${kind} in the statistics`);
    } finally { h.renderer.dispose(); }
  }
});

test("an effect listed before and after TAA keeps its place, because its passes can't have two sizes in a frame", async () => {
  for (const [kinds, label] of [[["ssao", "taa", "gtao", "toneMapping"], "gosx-gtao-denoise"], [["ssr", "taa", "ssr", "toneMapping"], "gosx-ssr-resolve"]] as const) {
    const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device) {
      const create = device.createTexture.bind(device);
      device.createTexture = (desc) => Object.assign(create(desc), { usage: desc.usage });
    } });
    try {
      const bundle = makePointsBundle({ id: "p", count: 1, positions: [0, 0, 0] });
      bundle.postEffects = kinds.map((kind) => ({ kind }));
      let labels: (string | undefined)[] = [];
      for (let i = 0; i < 4; i++) {
        const start = h.fake.state.renderPasses.length;
        h.renderer.render(bundle, { width: 320, height: 180 }, { nowMS: 1000 + i * 16 });
        await flushAsyncWork();
        labels = h.fake.state.renderPasses.slice(start).map((pass) => pass.descriptor.label);
      }
      assert.ok(labels.includes("gosx-taa-resolve"));
      assert.deepEqual(labels.filter((name) => name === label || name === "gosx-taa-resolve"), ["gosx-taa-resolve", label, label], String(kinds));
    } finally { h.renderer.dispose(); }
  }
});
