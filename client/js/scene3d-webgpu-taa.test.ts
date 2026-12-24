"use strict";
// WebGPU temporal anti-aliasing: jitter, history lifetime, motion vectors for
// moving meshes, the particle and water reactive masks, and the FXAA fallback.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");
const { createBoardWebGPUHarness, makePointsBundle, flushAsyncWork } = require("./runtime-test-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");

function extract(file, name) {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  const start = source.indexOf("function " + name + "(");
  return source.slice(start, source.indexOf("\n  }\n", start) + 4);
}

function loadTAA() {
  const source = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "taa-wgpu.ts"), "utf8");
  const cameraSource = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "temporal-camera.ts"), "utf8");
  const context = { GPUTextureUsage: { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 }, GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8, VERTEX: 32 }, GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 }, Float32Array, Math, JSON, Map, Set };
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
  const writes: any[] = [];
  const object = (kind: string) => (desc: any) => ({ kind, desc, size: desc.size, createView: () => ({ kind: kind + "-view" }), destroy() { this.destroyed = true; } });
  return checkGPUBindings({
    writes,
    createTexture: object("texture"), createBuffer: object("buffer"), createBindGroup: object("group"),
    createBindGroupLayout: object("layout"), createPipelineLayout: object("pipelineLayout"), createShaderModule: object("module"),
    queue: { writeBuffer: (buffer, offset, data) => writes.push({ buffer, offset, length: data.length }) },
  });
}

function stubPass(log) {
  return { setPipeline() {}, setBindGroup() {}, setVertexBuffer(slot, buffer, offset, size) { log.push(["vertex", slot, buffer, offset, size]); },
    draw(n, i) { log.push(["draw", n, i]); }, drawIndexed(n) { log.push(["drawIndexed", n]); }, end() {} };
}

function stubEncoder(log) {
  return { beginRenderPass: (desc) => { log.push(["pass", desc.label]); return stubPass(log); }, copyBufferToBuffer: (...args) => log.push(["copy", ...args.slice(1)]) };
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

function frame(view, extra = {}) {
  const projection = new Float32Array(32);
  projection.set([1.2, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -0.5, -1, 0, 0, -0.05, 0], 16);
  return Object.assign({ postProcessing: true, perspective: true, width: 320, height: 180, samples: 1, view, projection, projectionOffset: 16, viewProjection: identity(), now: 0 }, extra);
}

test("native TAA exposes its color history for authorized post input and retains copy fallback otherwise", () => {
  const device = stubDevice();
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), previousSkin: () => null, skinRecord: () => null,
    bindPositions: () => true, bindIndices: () => 0,
  }));
  const effects = [{ kind: "taa" }, { kind: "toneMapping" }, { kind: "sharpen" }];
  const colorView = {}, depthView = {};
  const step = (i, nativePostInput, colorFormat = "rgba16float") => {
    temporal.beginFrame(effects, frame(identity(), { now: i * 16 }));
    const log = [], encoder = stubEncoder(log), begin = encoder.beginRenderPass;
    let resolvedColorView;
    encoder.beginRenderPass = (desc) => {
      if (desc.label === "gosx-taa-resolve") resolvedColorView = desc.colorAttachments[0].view;
      return begin(desc);
    };
    temporal.resolve(encoder, effects, {
      colorView, colorFormat, depthView, samples: 1, objects: [], particles: [], frameGroup: {}, bundle: {}, nativePostInput,
    });
    return { log, resolvedColorView };
  };

  const warmup = step(0, false);
  assert.ok(warmup.log.some((entry) => entry[1] === "gosx-taa-copy"), "history-invalid fallback still copies");
  assert.strictEqual(temporal.nativePostView(), null);
  const first = step(1, true);
  assert.ok(first.resolvedColorView, "the resolve writes a color history attachment");
  assert.equal(temporal.stats().taaHistoryValid, 1, "native passthrough is exercised with valid temporal history");
  assert.ok(!first.log.some((entry) => entry[1] === "gosx-taa-copy"), "authorized native input avoids the copy pass");
  assert.strictEqual(temporal.nativePostView(), first.resolvedColorView);
  assert.strictEqual(temporal.reconstructedView(), null);

  const second = step(2, true);
  assert.ok(!second.log.some((entry) => entry[1] === "gosx-taa-copy"));
  assert.ok(second.resolvedColorView !== first.resolvedColorView, "color history advances to the other attachment");
  assert.strictEqual(temporal.nativePostView(), second.resolvedColorView);
  assert.strictEqual(temporal.reconstructedView(), null);

  const unauthorized = step(3, false);
  assert.ok(unauthorized.log.some((entry) => entry[1] === "gosx-taa-copy"), "unauthorized input retains the copy fallback");
  assert.strictEqual(temporal.nativePostView(), null, "an unauthorized frame exports no stale history");
  const unsupportedFormat = step(4, true, "rgba8unorm");
  assert.ok(unsupportedFormat.log.some((entry) => entry[1] === "gosx-taa-copy"), "non-float input retains the copy fallback");
  assert.strictEqual(temporal.nativePostView(), null, "an unsupported format exports no stale history");
});

test("a moving retained mesh and a skinned mesh draw motion vectors; still meshes do not", () => {
  const device = stubDevice(), log = [];
  const skin = { count: 900, outputBuffer: { size: 960 * 40 } }, positions = { tag: "positions" };
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), previousSkin: (obj) => obj._gosxTAAPreviousSkin || null,
    skinRecord: (obj) => obj.skinned ? skin : null,
    bindPositions: (pass, slot) => { pass.setVertexBuffer(slot, positions); return true; }, bindIndices: () => 36,
  }));
  const moving = { id: "crate", retainedGeometry: true, modelMatrix: identity(), vertexCount: 24 };
  const still = { id: "wall", retainedGeometry: true, modelMatrix: identity(), vertexCount: 24 };
  const hero = { id: "hero", skinned: true, retainedGeometry: true, modelMatrix: identity(), vertexCount: 900 };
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
  const made = [];
  const sized = () => {
    const device = stubDevice(), create = device.createBuffer;
    device.createBuffer = (desc) => { const buffer = create(desc); buffer.size = desc.size; made.push(buffer); return buffer; };
    return device;
  };
  let device = sized();
  const skin = { count: 900, outputBuffer: { size: 960 * 40 } }, owner = { id: "runner" };
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), previousSkin: (obj) => (obj.resourceOwner || obj)._gosxTAAPreviousSkin || null,
    skinRecord: (obj) => obj.skinned ? skin : null, bindPositions: () => true, bindIndices: () => 0,
  }));
  const effects = [{ kind: "taa" }];
  const copies = () => made.filter((buffer) => buffer.desc && buffer.desc.label === "gosx-taa-previous-skin");
  const step = (i, vertexCount = skin.count, viewCulled = false) => {
    // The scene hands the renderer a new draw record for the same owner every frame.
    const record = { id: "runner", skinned: true, resourceOwner: owner, modelMatrix: identity(), vertexCount, viewCulled };
    const log = [], encoder = stubEncoder(log);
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

test("previous skin history is reclaimed after owner churn and a visibility grace period", () => {
  const made = [];
  const device = stubDevice(), create = device.createBuffer;
  device.createBuffer = (desc) => {
    const buffer = create(desc), destroy = buffer.destroy;
    buffer.destroy = function() { this.destroyCalls = (this.destroyCalls || 0) + 1; destroy.call(this); };
    made.push(buffer); return buffer;
  };
  const skin = { count: 4, outputBuffer: {} };
  const temporal = api.wgpuCreateTemporalAA(() => ({
    device, linearSampler: {}, materialGroup: () => ({}), previousSkin: (obj) => (obj.resourceOwner || obj)._gosxTAAPreviousSkin || null,
    skinRecord: (obj) => obj.skinned ? skin : null, bindPositions: () => true, bindIndices: () => 0,
  }));
  const effects = [{ kind: "taa" }];
  let now = 0;
  const advance = (i, owners = [], active = true) => {
    const selected = active ? effects : [];
    const current = owners.map((owner) => ({ id: owner.id, skinned: true, resourceOwner: owner, modelMatrix: identity(), vertexCount: 4 }));
    const encoder = stubEncoder([]);
    temporal.beginFrame(selected, frame(identity(), { now: now += active ? 16 : 0 }));
    temporal.capturePreviousSkins(encoder, current);
    if (active) temporal.resolve(encoder, selected, { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: current, particles: [], frameGroup: {}, bundle: {} });
  };

  const first = { id: "visible" };
  advance(0, [first]); advance(1, [first]);
  const firstBuffer = first._gosxTAAPreviousSkin;
  assert.ok(firstBuffer);
  for (let i = 2; i < 121; i++) advance(i, [], false);
  advance(121, [first]);
  assert.strictEqual(first._gosxTAAPreviousSkin, firstBuffer, "a visible return inside the grace period retains valid motion history");
  const protectedOwner = { id: "other-owner" };
  advance(122, [protectedOwner]);
  const protectedBuffer = protectedOwner._gosxTAAPreviousSkin, foreignBuffer = { destroy() { this.destroyed = true; } }, foreignDevice = {};
  protectedOwner._gosxTAAPreviousSkin = foreignBuffer; protectedOwner._gosxTAAPreviousSkinDevice = foreignDevice;
  for (let i = 123; i < 244; i++) advance(i, [], false);
  assert.equal(firstBuffer.destroyed, true, "an owner inactive beyond 120 render calls is released");
  assert.equal(firstBuffer.destroyCalls, 1, "a released history buffer is destroyed once");
  assert.equal(first._gosxTAAPreviousSkin, null);
  assert.equal(protectedBuffer.destroyed, true);
  assert.strictEqual(protectedOwner._gosxTAAPreviousSkin, foreignBuffer, "stale cleanup leaves a replacement buffer owned elsewhere untouched");
  assert.strictEqual(protectedOwner._gosxTAAPreviousSkinDevice, foreignDevice);

  for (let i = 244; i < 380; i++) advance(i, [{ id: "churn-" + i }]);
  const copies = () => made.filter((buffer) => buffer.desc && buffer.desc.label === "gosx-taa-previous-skin");
  const live = copies().filter((buffer) => !buffer.destroyed);
  // Eviction is strictly after 120 unseen calls, so 120 prior owners plus the visible current owner remain live.
  assert.equal(live.length, 121, `owner churn retains the 120-call grace window plus the current owner (got ${live.length})`);
  const finalOwner = { id: "dispose" };
  advance(380, [finalOwner]);
  temporal.dispose();
  assert.equal(finalOwner._gosxTAAPreviousSkin, null, "dispose releases and clears current owner history");
  assert.ok(copies().every((buffer) => buffer.destroyed && buffer.destroyCalls === 1), "evicted and disposed history buffers are each destroyed once");
  assert.strictEqual(protectedOwner._gosxTAAPreviousSkin, foreignBuffer, "dispose does not clear another buffer");
});

test("a resized skin output survives until the encoding frame has submitted", async () => {
  const passes = "../runtime/scene3d/webgpu-passes.ts";
  const functions = extract(passes, "webGPUElioEnsureOutputBuffer");
  const context = {
    GPUBufferUsage: { STORAGE: 128, VERTEX: 32, COPY_DST: 8, COPY_SRC: 4 }, queueMicrotask,
    wgpuTrackedBufferSize: (buffer) => buffer.size,
    wgpuCreateTrackedBuffer(mesh, device, usage, size) {
      const buffer = device.createBuffer({ usage, size });
      mesh.pointsEntryGPUBuffers.add(buffer);
      return buffer;
    },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);

  const device = stubDevice(), mesh = { pointsEntryGPUBuffers: new Set() }, record = {};
  const copySource = context.webGPUElioEnsureOutputBuffer(mesh, device, record, 64);
  const grown = context.webGPUElioEnsureOutputBuffer(mesh, device, record, 128);
  assert.notStrictEqual(grown, copySource);
  assert.ok(!copySource.destroyed, "the frame can still submit a copy from the old output");
  await new Promise(queueMicrotask);
  assert.equal(copySource.destroyed, true);
  assert.ok(!mesh.pointsEntryGPUBuffers.has(copySource));
  assert.ok(!grown.destroyed && mesh.pointsEntryGPUBuffers.has(grown));
});

test("history resets on a camera cut, a resize and a long gap", () => {
  const device = stubDevice();
  const temporal = api.wgpuCreateTemporalAA(() => ({ device, linearSampler: {}, materialGroup: () => ({}), previousSkin: () => null, skinRecord: () => null, bindPositions: () => true, bindIndices: () => 0 }));
  const effects = [{ kind: "taa" }];
  const resolveFrame = { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: [], particles: [], frameGroup: {}, bundle: {} };
  const step = (view, extra) => { const valid = temporal.beginFrame(effects, frame(view, extra)); temporal.resolve(stubEncoder([]), effects, resolveFrame); return valid; };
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
  const device = stubDevice(), depths = [], confidence = [], slots = [];
  const makeTexture = device.createTexture, makeGroup = device.createBindGroup;
  device.createTexture = (desc) => {
    const texture = makeTexture(desc);
    if (desc.label === "gosx-taa-depth-history") depths.push(texture);
    if (desc.label === "gosx-taa-confidence") confidence.push(texture);
    return texture;
  };
  let bindings;
  device.createBindGroup = (desc) => {
    if (desc.layout.desc.label === "gosx-taa-resolve") bindings = desc.entries;
    return makeGroup(desc);
  };
  const temporal = api.wgpuCreateTemporalAA(() => ({ device, linearSampler: {}, materialGroup: () => ({}), previousSkin: () => null, skinRecord: () => null, bindPositions: () => true, bindIndices: () => 0 }));
  const effects = [{ kind: "taa" }], main = {}, msaa = {};
  const step = (index, base, samples = 1) => {
    temporal.beginFrame(effects, frame(identity(), { now: index * 16, samples }));
    const depthView = temporal.selectDepthView(base);
    const encoder = stubEncoder([]), begin = encoder.beginRenderPass;
    let targets;
    encoder.beginRenderPass = (desc) => {
      if (desc.label === "gosx-taa-resolve") targets = desc.colorAttachments;
      return begin(desc);
    };
    temporal.resolve(encoder, effects, { colorView: {}, colorFormat: "rgba16float", depthView, samples, objects: [], particles: [], frameGroup: {}, bundle: {} });
    assert.equal(targets.length, 2);
    slots.push({ color: targets[0].view, confidence: targets[1].view, previousConfidence: bindings.find((entry) => entry.binding === 7).resource });
    assert.strictEqual(bindings.find((entry) => entry.binding === 2).resource, depthView);
    return { depthView, previous: bindings.find((entry) => entry.binding === 6).resource };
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
  const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device: any) {
    const create = device.createTexture.bind(device);
    device.createTexture = (desc: any) => Object.assign(create(desc), { usage: desc.usage });
  } });
  const canvas = h.canvas.getContext("webgpu");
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
    const stats = h.mount.__gosxScene3DWebGPUStats;
    assert.equal(stats.taaActive, 1);
    assert.equal(stats.taaHistoryValid, 1);
    const module = h.fake.state.shaderModules.find((m) => m.label === "taa-resolve");
    assert.match(module.code, /toYCoCg/);
    assert.match(module.code, /reactive \* 0\.85/);
    assert.ok(h.fake.state.writeBufferCalls.some((call) => call.offset === 64 && call.data && call.data.length >= 16), "the jittered projection is re-uploaded");
    const maskPipeline = h.fake.state.renderPipelines.find((p) => p.desc && p.desc.label === "gosx-taa-particle-mask");
    assert.ok(maskPipeline, "particle mask pipeline is created");
    assert.equal(maskPipeline.desc.layout.desc.bindGroupLayouts[1].desc.entries.length, 0, "particle mask uses an empty group(1) layout without material textures");
  } finally { h.renderer.dispose(); }
});
