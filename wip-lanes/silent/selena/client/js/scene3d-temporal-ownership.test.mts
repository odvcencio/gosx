import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const here: string = path.dirname(fileURLToPath(import.meta.url));
const repoRoot: string = path.join(here, "..", "..");
const scene3dDir: string = path.join(repoRoot, "client", "runtime", "scene3d");

function transpile(rel: string): string {
  const src: string = fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const out: ts.TranspileOutput = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
    fileName: rel,
  });
  assert.equal((out.diagnostics ?? []).length, 0, rel + " transpile errors");
  return out.outputText;
}

function loadInto(ctx: any, rel: string): void {
  vm.runInContext(transpile(rel), ctx, { filename: rel });
}

interface MockGpu {
  device: any;
  createdTextures: any[];
  recordedPasses: any[];
}

function makeMockGpu(): MockGpu {
  const createdTextures: any[] = [];
  const recordedPasses: any[] = [];
  let seq: number = 1;
  const makePass: any = (rec: any): any => ({
    setPipeline(pipe: any): void { rec.pipeline = pipe; },
    setBindGroup(_slot: number, group: any): void { rec.bindGroup = group; },
    setVertexBuffer(): void {},
    setIndexBuffer(): void {},
    draw(): void { rec.draws = (rec.draws ?? 0) + 1; },
    drawIndexed(): void { rec.draws = (rec.draws ?? 0) + 1; },
    dispatchWorkgroups(): void { rec.dispatches = (rec.dispatches ?? 0) + 1; },
    end(): void { rec.ended = true; },
  });
  const device: any = checkGPUBindings({
    queue: {
      writeBuffer(buffer: any, _offset: number, data: ArrayBuffer | Float32Array): void {
        buffer.upload = new Float32Array(data).slice();
      },
      writeTexture(): void {},
      submit(): void {},
    },
    createBuffer(desc: any): any {
      return { _id: seq++, label: desc.label ?? "", size: desc.size ?? 0, destroyed: false,
        destroy(): void { this.destroyed = true; } };
    },
    createTexture(desc: any): any {
      const sizeArr: number[] = Array.isArray(desc.size) ? desc.size
        : [desc.size.width, desc.size.height, desc.size.depthOrArrayLayers ?? 1];
      const tex: any = {
        _id: seq++, label: desc.label ?? "", width: sizeArr[0], height: sizeArr[1],
        format: desc.format, usage: desc.usage, destroyed: false,
        createView(): any { return { _texId: tex._id, texture: tex, label: tex.label }; },
        destroy(): void { this.destroyed = true; },
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler(desc: any): any { return { _id: seq++, label: desc?.label ?? "" }; },
    createBindGroupLayout(desc: any): any { return { _id: seq++, desc }; },
    createPipelineLayout(desc: any): any { return { _id: seq++, desc }; },
    createShaderModule(desc: any): any { return { _id: seq++, label: desc.label ?? "" }; },
    createRenderPipeline(desc: any): any { return { _id: seq++, label: desc.label ?? "" }; },
    createComputePipeline(desc: any): any { return { _id: seq++, label: desc.label ?? "" }; },
    createBindGroup(desc: any): any { return { _id: seq++, layout: desc.layout, entries: desc.entries }; },
    createCommandEncoder(desc: any): any {
      const encoder: any = {
        label: desc?.label ?? "",
        beginRenderPass(passDesc: any): any {
          const rec: any = { kind: "render", label: passDesc.label ?? "",
            attachments: (passDesc.colorAttachments ?? []).map((a: any): any => a.view),
            depthAttachment: passDesc.depthStencilAttachment?.view ?? null };
          recordedPasses.push(rec);
          return makePass(rec);
        },
        beginComputePass(passDesc: any): any {
          const rec: any = { kind: "compute", label: passDesc?.label ?? "" };
          recordedPasses.push(rec);
          return makePass(rec);
        },
        finish(): any { return { _encoder: true }; },
      };
      return encoder;
    },
  });
  return { device, createdTextures, recordedPasses };
}

function makeSandbox(extra: Record<string, unknown>): any {
  const sandbox: any = {
    console, Math, JSON, Number, Object, Array, String, Boolean,
    Float32Array, Float64Array, Uint32Array, Uint16Array, Uint8Array, ArrayBuffer, DataView,
    Map, Set, WeakMap, Promise, Error,
    performance: { now: (): number => sandboxNow },
    navigator: { gpu: {} },
    GPUBufferUsage: { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1 },
    setTimeout,
    ...extra,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

let sandboxNow: number = 0;

function perspective(fovScale: number): Float32Array {
  return new Float32Array([
    fovScale, 0, 0, 0,
    0, fovScale * 1.5, 0, 0,
    0, 0, -0.5, -1,
    0, 0, -0.05, 0,
  ]);
}

function viewAt(x: number, yawCos: number, yawSin: number): Float32Array {
  // Column-major view matrix: camera at (x,0,0) looking mostly down -Z, yawed.
  return new Float32Array([
    yawCos, 0, -yawSin, 0,
    0, 1, 0, 0,
    yawSin, 0, yawCos, 0,
    -x * yawCos, 0, x * yawSin, 1,
  ]);
}

function identityView(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

// ---------------------------------------------------------------------------
// RenderGraph ownership: imported targets carry an access declaration and
// attachment usage is validated at compile time.
// ---------------------------------------------------------------------------

test("rendergraph rejects writes to a read-only imported target and reads past a writable one", (): void => {
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  const api: any = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;
  assert.ok(api, "rendergraph api present");

  assert.throws((): any => api.compile({
    targets: [
      { name: "history", format: "rgba16float", lifetime: "external", externalAccess: "read-only", scale: 1 },
      { name: "step", format: "rgba16float", scale: 1 },
    ],
    passes: [
      { name: "bloom", kind: "render", edges: [{ target: "history", access: "read" }, { target: "step", access: "write" }] },
      { name: "grade", kind: "render", edges: [{ target: "step", access: "read" }, { target: "history", access: "write" }] },
    ],
    outputs: ["history"],
  }, 64, 64), /read-only/, "writing imported read-only history must be rejected");

  assert.throws((): any => api.compile({
    targets: [
      { name: "swapchain", format: "bgra8unorm", lifetime: "external", externalAccess: "writable", width: 64, height: 64 },
      { name: "step", format: "rgba16float", scale: 1 },
    ],
    passes: [
      { name: "peek", kind: "render", edges: [{ target: "swapchain", access: "read" }, { target: "step", access: "write" }] },
    ],
    outputs: ["step"],
  }, 64, 64), /read/, "reading a writable-only imported target must be rejected");

  // Unspecified imported targets keep legacy read-write behaviour.
  const legacy: any = api.compile({
    targets: [
      { name: "out", format: "rgba16float", lifetime: "external", width: 64, height: 64 },
      { name: "step", format: "rgba16float", scale: 1 },
    ],
    passes: [
      { name: "draw", kind: "render", edges: [{ target: "step", access: "write" }] },
      { name: "present", kind: "render", edges: [{ target: "step", access: "read" }, { target: "out", access: "write" }] },
    ],
    outputs: ["out"],
  }, 64, 64);
  assert.ok(legacy.orderedPasses.length >= 2, "legacy unspecified external access still compiles");
});

test("rendergraph validates attachment usage against edge access", (): void => {
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  const api: any = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;

  assert.throws((): any => api.compile({
    targets: [
      { name: "sampled-only", format: "rgba16float", width: 64, height: 64, usage: ["texture-binding"] },
      { name: "out", format: "rgba16float", lifetime: "external", width: 64, height: 64 },
    ],
    passes: [
      { name: "draw", kind: "render", edges: [{ target: "sampled-only", access: "write" }, { target: "out", access: "write" }] },
    ],
    outputs: ["out"],
  }, 64, 64), /render-attachment|storage-binding/, "write edge needs a writable attachment usage");

  assert.throws((): any => api.compile({
    targets: [
      { name: "drawn-only", format: "rgba16float", width: 64, height: 64, usage: ["render-attachment"] },
      { name: "out", format: "rgba16float", lifetime: "external", width: 64, height: 64 },
    ],
    passes: [
      { name: "draw", kind: "render", edges: [{ target: "drawn-only", access: "write" }] },
      { name: "peek", kind: "render", edges: [{ target: "drawn-only", access: "read" }, { target: "out", access: "write" }] },
    ],
    outputs: ["out"],
  }, 64, 64), /texture-binding|storage-binding/, "read edge needs a sampleable/storage usage");
});

// ---------------------------------------------------------------------------
// Post chain destinations: TAAU history is read-only input. Bloom, grading
// and tone mapping must write alternating transient targets, never history.
// ---------------------------------------------------------------------------

test("post rendergraph spec never writes scene-input and alternates transient targets", (): void => {
  const ctx: any = makeSandbox({
    sceneNumber: (v: any, f: any): number => (Number.isFinite(Number(v)) ? Number(v) : f),
    wgpuPostCanPresent: (kind: string, _w: number, _h: number, _cw: number, _ch: number, _fmt: string, last: boolean): boolean => last && kind === "toneMapping",
  });
  loadInto(ctx, "client/runtime/scene3d/webgpu-postfx.ts");
  const built: any = ctx.wgpuBuildPostRenderGraphSpec(
    [{ kind: "bloom" }, { kind: "colorGrade" }, { kind: "toneMapping" }],
    { targetFormat: "rgba16float", presentationFormat: "bgra8unorm", scaledW: 64, scaledH: 64, canvasW: 64, canvasH: 64, directDisabled: false });
  const spec: any = built.spec;
  const destinations: string[] = [];
  for (const pass of spec.passes) {
    for (const edge of pass.edges) {
      if (edge.access === "write" || edge.access === "readwrite") destinations.push(pass.name + "->" + edge.target);
    }
  }
  assert.ok(destinations.length >= 4, "recorded destinations: " + destinations.join(", "));
  assert.ok(!destinations.some((d: string): boolean => d.endsWith("->scene-input")),
    "no post pass may write the imported scene-input (TAAU history): " + destinations.join(", "));
  const sceneInput: any = spec.targets.find((t: any): boolean => t.name === "scene-input");
  assert.equal(sceneInput.externalAccess, "read-only", "scene-input is imported read-only");
  assert.ok((sceneInput.usage ?? []).includes("texture-binding"), "scene-input is sampleable");
  assert.ok(!(sceneInput.usage ?? []).includes("render-attachment"), "scene-input cannot be a render attachment");
  const writes: string[] = destinations.map((d: string): string => d.split("->")[1] as string);
  const transientWrites: string[] = writes.filter((w: string): boolean => w.startsWith("post-step"));
  assert.ok(new Set(transientWrites).size >= 2, "transient destinations alternate: " + transientWrites.join(","));
  for (let i: number = 1; i < transientWrites.length; i++) {
    assert.notEqual(transientWrites[i], transientWrites[i - 1], "consecutive passes never share a transient destination");
  }
});

test("post rendergraph manager hands out destinations that are never the history view", (): void => {
  const gpu: MockGpu = makeMockGpu();
  const ctx: any = makeSandbox({
    sceneNumber: (v: any, f: any): number => (Number.isFinite(Number(v)) ? Number(v) : f),
    wgpuPostCanPresent: (): boolean => false,
  });
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  loadInto(ctx, "client/runtime/scene3d/webgpu-postfx.ts");
  const manager: any = ctx.wgpuCreatePostRenderGraphManager(gpu.device, "bgra8unorm", "rgba16float");
  const effects: any[] = [{ kind: "bloom" }, { kind: "colorGrade" }, { kind: "toneMapping" }];
  const historyTex: any = gpu.device.createTexture({ label: "taau-history", size: [64, 64, 1], format: "rgba16float", usage: 0x14 });
  const historyView: any = historyTex.createView();
  const finalTex: any = gpu.device.createTexture({ label: "swapchain", size: [64, 64, 1], format: "bgra8unorm", usage: 0x10 });
  const finalView: any = finalTex.createView();
  assert.equal(manager.ensure(effects, 64, 64, 64, 64, false, false), true, "post graph activates");
  manager.setExternals(historyView, finalView, historyTex, finalTex);
  assert.throws(() => manager.setExternals({}, {}, historyTex, historyTex), /alias/);
  assert.throws(() => manager.setExternals({}, {}, historyTex, null), /texture/);
  const deferred = {};
  gpu.device.__gosxPipelineGuard = { canvasView: deferred };
  manager.setExternals(historyView, deferred, historyTex, null);
  const destinations: any[] = [];
  let current: any = historyView;
  for (let i: number = 0; i < effects.length; i++) {
    const out: any = manager.outputViewForPass(i, current, finalView, false);
    assert.ok(out, "pass " + i + " gets a destination");
    assert.notEqual(out, historyView, "pass " + i + " must not write TAAU history");
    assert.notEqual(out, current, "pass " + i + " destination differs from its input");
    destinations.push(out);
    current = out;
  }
  assert.notEqual(destinations[0], destinations[1], "destinations alternate (bloom composite -> grade)");
  assert.notEqual(destinations[1], destinations[2], "destinations alternate (grade -> tone mapping)");
  manager.dispose();
});

// ---------------------------------------------------------------------------
// Shared temporal camera history: separate view + unjittered projection.
// ---------------------------------------------------------------------------

test("temporal camera: static, slow and small-rotation frames keep history; cuts, FOV jumps and gaps reset with reasons", (): void => {
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  let state = ctx.sceneTemporalCameraState(), pending = ctx.sceneTemporalCameraState();
  const proj: Float32Array = perspective(1.2);
  let now: number = 0;
  const step: any = (view: Float32Array, p: Float32Array, offset: number): string => {
    now += 16;
    ctx.sceneTemporalCameraSnapshot(pending, view, p, offset, now);
    const reason: string = ctx.sceneTemporalCameraResetReason(state, pending);
    [state, pending] = [pending, state];
    return reason;
  };
  assert.equal(step(identityView(), proj, 0), "", "first frame seeds history without a cut reason");
  for (let i: number = 0; i < 32; i++) {
    assert.equal(step(identityView(), proj, 0), "", "static frame " + i + " keeps history");
  }
  for (let i: number = 1; i <= 8; i++) {
    assert.equal(step(viewAt(i * 0.05, 1, 0), proj, 0), "", "slow translation step " + i + " keeps history");
  }
  const smallYaw: Float32Array = viewAt(0.4, Math.cos(0.01), Math.sin(0.01));
  assert.equal(step(smallYaw, proj, 0), "", "small rotation keeps history");
  // Rendering mutates the projection only after the camera snapshot.
  const jittered: Float32Array = perspective(1.2);
  assert.equal(step(smallYaw, jittered, 0), "");
  jittered[8] = 0.001; jittered[9] = -0.002;
  assert.equal(step(smallYaw, perspective(1.2), 0), "",
    "post-snapshot jitter leaves the previous projection intact");
  for (const axis of [8, 9]) {
    const shifted = perspective(1.2);
    shifted[axis] = 0.001;
    assert.equal(step(smallYaw, shifted, 0), "projection-change", "lens offset at " + axis);
    assert.equal(step(smallYaw, shifted, 0), "", "a stable off-axis lens keeps history");
    assert.equal(step(smallYaw, proj, 0), "projection-change", "recentering the lens resets history");
  }
  assert.equal(step(viewAt(10, 1, 0), proj, 0), "camera-cut", "sudden translation records a camera cut");
  const packed: Float32Array = new Float32Array(32);
  packed.set(perspective(1.2), 16);
  assert.equal(step(viewAt(10, 1, 0), packed, 16), "", "packed projection at offset seeds/compares cleanly");
  packed[16] = 2.4; // sudden FOV change inside the packed segment
  assert.equal(step(viewAt(10, 1, 0), packed, 16), "projection-change", "sudden FOV change records projection-change");
  packed[16] = 1.2;
  assert.equal(step(viewAt(10, 1, 0), packed, 16), "projection-change", "restoring FOV is also a projection change");
  now += 1000;
  assert.equal(step(viewAt(10, 1, 0), packed, 16), "gap",
    "a long frame gap records gap");
  const turned: Float32Array = viewAt(10, 0, -1);
  assert.equal(step(turned, packed, 16), "camera-cut", "a sudden turn records a camera cut");
});

// ---------------------------------------------------------------------------
// Native WebGPU TAA controller integration through the shared comparison.
// ---------------------------------------------------------------------------

test("webgpu TAA: 32 static frames accumulate, slow moves keep history, FOV jump and resize reset with recorded reasons", (): void => {
  sandboxNow = 0;
  const gpu: MockGpu = makeMockGpu();
  const ctx: any = makeSandbox({
    sceneNumber: (v: any, f: any): number => (Number.isFinite(Number(v)) ? Number(v) : f),
    sceneMat4MultiplyInto: (out: Float32Array): void => { out.fill(0); },
    sceneWebGPUInvertMat4: (): boolean => true,
    wgpuCreateValidatedPipeline: (_d: any, _k: any, desc: any): any => ({ desc }),
    wgpuRequirePipeline: (p: any): any => p,
    WGSL_FRAME_STRUCTS: "struct FrameUniforms { a: mat4x4f }",
    WGSL_POINTS_SHADE: "",
    WGSL_POINTS_UNIFORM_FIELDS: "",
  });
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  loadInto(ctx, "client/runtime/scene3d/taa-wgpu.ts");
  const taa: any = ctx.wgpuCreateTemporalAA((): any => ({
    device: gpu.device, linearSampler: {}, skinRecord: (): any => null, previousSkin: (): any => null,
  }));
  const encoder: any = gpu.device.createCommandEncoder({ label: "frame" });
  const frameFor: any = (view: Float32Array, proj: Float32Array, w: number): any => ({
    postProcessing: true, perspective: true, width: w, height: 64, samples: 1,
    view, projection: proj, projectionOffset: 16, viewProjection: identityView(), now: sandboxNow,
    colorView: {}, depthView: {}, colorFormat: "rgba16float", objects: [], particles: [], bundle: {},
  });
  const packedProj: any = (): Float32Array => {
    const p: Float32Array = new Float32Array(32);
    p.set(perspective(1.2), 16);
    return p;
  };
  const begin: any = (view: Float32Array, proj: Float32Array, w: number): boolean => {
    sandboxNow += 16;
    return taa.beginFrame([{ kind: "taa" }], frameFor(view, proj, w));
  };
  const resolve: any = (): void => {
    taa.resolve(encoder, [{ kind: "taa" }], frameFor(identityView(), packedProj(), 64));
  };
  begin(identityView(), packedProj(), 64); resolve();
  for (let i: number = 0; i < 32; i++) {
    assert.equal(begin(identityView(), packedProj(), 64), true, "static frame " + i + " accumulates");
    resolve();
  }
  assert.equal(taa.stats().taaResets, 0, "no resets across 32 static frames");
  assert.equal(begin(viewAt(0.05, 1, 0), packedProj(), 64), true, "slow translation keeps history");
  resolve();
  const fov: Float32Array = packedProj(); fov[16] = 2.4;
  assert.equal(begin(viewAt(0.05, 1, 0), fov, 64), false, "sudden FOV change drops history");
  assert.equal(taa.stats().taaResetReason, "projection-change");
  assert.equal(taa.stats().taaResets, 1);
  begin(identityView(), packedProj(), 64); resolve();
  assert.equal(begin(identityView(), packedProj(), 128), false, "resize frame drops history and re-seeds on resolve");
  assert.equal(taa.stats().taaResetReason, "resize", "resize is recorded as the reset reason");
  begin(identityView(), packedProj(), 64); resolve();
  for (let i = 1; i <= 20; i++) {
    const view = viewAt(i * 0.2, 1, 0);
    begin(view, packedProj(), 64);
    if (i % 2) taa.resolve(null, [{ kind: "taa" }], frameFor(view, packedProj(), 64));
  }
  assert.equal(taa.stats().taaHistoryValid, 0, "unresolved frames cannot refresh history");
  assert.equal(taa.stats().taaResetReason, "camera-cut");
  resolve();
  assert.ok(begin(viewAt(4.1, 1, 0), packedProj(), 64));
  for (let i = 0; i < 16; i++) begin(viewAt(4.1, 1, 0), packedProj(), 64);
  assert.equal(taa.stats().taaResetReason, "gap");
  // Compute TAAU supplies its velocity pass with an already jittered matrix.
  const motion = [{ kind: "motionBlur" }];
  const velocityFrame = (phase: number, shift: number) => {
    sandboxNow += 16;
    const p = packedProj();
    p[24] = shift;
    const velocityJitter = ctx.sceneWebGPUTAAJitter(p, 16, 64, 64, phase);
    const rendered = p.slice();
    const frame = { ...frameFor(identityView(), p, 64), velocityJitter };
    taa.beginFrame(motion, frame);
    assert.deepEqual(p, rendered, "the velocity pass still rasterizes with jitter");
    taa.resolve(encoder, motion, frame);
    return taa.stats();
  };
  const initial = velocityFrame(0, 0.001);
  assert.equal(velocityFrame(1, 0.001).taaResets, initial.taaResets);
  const shifted = velocityFrame(2, 0.002);
  assert.equal(shifted.taaResets, initial.taaResets + 1);
  assert.equal(shifted.taaResetReason, "projection-change");
  taa.dispose();
});

// ---------------------------------------------------------------------------
// TAAU controller: offset-packed projection, sharpening on/off destinations.
// ---------------------------------------------------------------------------

for (const [source, options, size, expected, phases] of [
  ["config", { config: { renderScale: 0.5 } }, 128, 64, 32],
  ["bundle", { bundle: { environment: { taau: { renderScale: 0.5 } } } }, 128, 64, 32],
  ["already scaled viewport", { config: { renderScale: 0.5 } }, 96, 96, 15],
] as const) {
  test(`TAAU render scale from ${source}`, () => {
    const ctx = makeSandbox({});
    for (const file of ["temporal-camera", "taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
    const ctrl = ctx.__gosx_scene3d_taau_wgpu_api.createTAAUController({ device: makeMockGpu().device });
    const frame = ctrl.beginFrame({
      renderWidth: size, renderHeight: size, outputWidth: 128, outputHeight: 128,
      colorView: {}, depthView: {}, ...options,
    });
    assert.deepEqual([frame.renderWidth, frame.renderHeight, frame.jitterPhases, frame.upscaled],
      [expected, expected, phases, true]);
    ctrl.dispose();
  });
}

test("taau: packed-offset FOV resets history, resize resets, RCAS output is not a history slot", (): void => {
  const gpu: MockGpu = makeMockGpu();
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  loadInto(ctx, "client/runtime/scene3d/taau-wgpu.ts");
  const api: any = ctx.window.__gosx_scene3d_taau_wgpu_api;
  const ctrl: any = api.createTAAUController((): any => ({ device: gpu.device }));
  const sceneTex: any = gpu.device.createTexture({ label: "scene", size: [64, 64, 1], format: "rgba16float", usage: 0x14 });
  const depthTex: any = gpu.device.createTexture({ label: "depth", size: [64, 64, 1], format: "depth32float", usage: 4 });
  const packed: any = (scale: number): Float32Array => {
    const p: Float32Array = new Float32Array(32);
    p.set(perspective(scale), 16);
    return p;
  };
  const frame: any = (proj: Float32Array, rw: number, view: Float32Array, rcas: boolean): any => ({
    renderWidth: rw, renderHeight: 64, outputWidth: 128, outputHeight: 128,
    colorView: sceneTex.createView(), depthView: depthTex.createView(), velocityView: null,
    viewProjection: identityView(), projection: proj, projectionOffset: 16, view: view,
    applyJitter: false, samples: 1, nowMs: sandboxNow, config: { enableRCAS: rcas },
  });
  sandboxNow = 0;
  const encoder: any = gpu.device.createCommandEncoder({ label: "taau" });
  const runFrame: any = (proj: Float32Array, rw: number, view: Float32Array, rcas: boolean): any => {
    sandboxNow += 16;
    const f: any = frame(proj, rw, view, rcas);
    const begin: any = ctrl.beginFrame(f);
    assert.equal(ctrl.resolve(encoder, f), true, "taau resolve runs");
    return begin;
  };
  runFrame(packed(1.2), 64, identityView(), true);
  for (let i: number = 0; i < 32; i++) runFrame(packed(1.2), 64, identityView(), true);
  assert.equal(ctrl.stats().historyValid, true, "history valid after static frames");
  assert.equal(ctrl.stats().resets, 0, "no resets across static frames");
  const rcasOut: any = ctrl.outputView();
  assert.ok(rcasOut, "RCAS output exists when sharpening enabled");
  runFrame(packed(1.2), 64, viewAt(0.05, 1, 0), true);
  assert.equal(ctrl.stats().resets, 0, "slow translation keeps TAAU history");
  const fovBegin: any = runFrame(packed(2.4), 64, viewAt(0.05, 1, 0), true);
  assert.equal(fovBegin.historyValid, false, "packed-offset FOV change invalidates history before resolve");
  assert.equal(fovBegin.resetReason, "projection-change", "FOV reset reason recorded");
  assert.equal(ctrl.stats().resets, 1);
  // Same-generation RCAS comparison (no resize between the two reads, so
  // unequal views actually prove separation): identify both live history
  // slots by label, then show the RCAS output is neither of them.
  const historyIds: number[] = gpu.createdTextures
    .filter((t: any): boolean => String(t.label).includes("history-"))
    .map((t: any): number => t._id as number);
  assert.equal(historyIds.length, 2, "two live TAAU history slots: " + historyIds.join(","));
  assert.ok(!historyIds.includes(rcasOut._texId), "RCAS output is a separate texture from both history slots");
  // Sharpening off at the same size: the output is one live history slot,
  // which downstream passes must treat as read-only (rendergraph tests).
  runFrame(packed(2.4), 64, viewAt(0.05, 1, 0), false);
  const historyOut: any = ctrl.outputView();
  assert.ok(historyOut, "output exists with sharpening disabled");
  assert.ok(historyIds.includes(historyOut._texId), "without RCAS the output is a live history slot");
  assert.notEqual(rcasOut._texId, historyOut._texId, "RCAS output differs from the history slot texture");
  const resizeBegin: any = runFrame(packed(2.4), 32, viewAt(0.05, 1, 0), true);
  assert.equal(resizeBegin.historyValid, false, "resize invalidates history");
  assert.equal(ctrl.stats().resets, 2, "resize counted as a reset");
  ctrl.dispose();
});

// ---------------------------------------------------------------------------
// WebGL2: history FBOs are never ordinary ping-pong destinations, and the
// GL history shares the camera reset semantics.
// ---------------------------------------------------------------------------

test("webgl post target selection excludes the protected history texture and the current input", (): void => {
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/webgl-postfx.ts");
  const select: any = ctx.sceneWebGLPostSelectTarget;
  assert.equal(typeof select, "function", "target selector exists");
  const sceneFBO: any = { colorTex: { id: "scene" } };
  const auxFBO: any = { colorTex: { id: "aux" } };
  const scratchFBO: any = { colorTex: { id: "scratch" } };
  const historyTex: any = { id: "history" };
  const picked: any = select(historyTex, sceneFBO, auxFBO, scratchFBO, false, [historyTex]);
  assert.ok(picked, "a destination exists after temporal resolve");
  assert.notEqual(picked.colorTex, historyTex, "destination is never the history texture");
  assert.equal(select(auxFBO.colorTex, sceneFBO, auxFBO, scratchFBO, true, [historyTex]), scratchFBO,
    "depth-reading pass from aux writes scratch, preserving scene depth");
  assert.equal(select(sceneFBO.colorTex, sceneFBO, auxFBO, scratchFBO, true, [historyTex]), auxFBO,
    "depth-reading pass from scene writes aux");
  assert.equal(select(sceneFBO.colorTex, sceneFBO, auxFBO, scratchFBO, false, [historyTex]), auxFBO,
    "plain pass from scene writes aux");
  assert.equal(select(auxFBO.colorTex, sceneFBO, auxFBO, scratchFBO, false, [historyTex]), sceneFBO,
    "plain pass from aux writes scene");
  // Protected textures as actual candidates: when the ping-pong partner is
  // protected (history), the selector must fall through to scratch, never
  // hand the protected texture out as a destination.
  assert.equal(select(sceneFBO.colorTex, sceneFBO, auxFBO, scratchFBO, false, [auxFBO.colorTex]), scratchFBO,
    "protected aux candidate is skipped for scratch");
  assert.equal(select(auxFBO.colorTex, sceneFBO, auxFBO, scratchFBO, false, [sceneFBO.colorTex]), scratchFBO,
    "protected scene candidate is skipped for scratch");
  assert.equal(select(sceneFBO.colorTex, sceneFBO, auxFBO, scratchFBO, true, [auxFBO.colorTex]), scratchFBO,
    "depth-reading pass skips protected aux for scratch");
  assert.equal(select(sceneFBO.colorTex, sceneFBO, auxFBO, scratchFBO, false, [auxFBO, scratchFBO]), null,
    "every candidate protected or current yields no destination");
});

test("webgl temporal history shares camera reset reasons and stores unjittered projection", (): void => {
  sandboxNow = 0;
  const glConst: any = { FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 1, TEXTURE0: 0, TEXTURE_2D: 2 };
  const gl: any = {
    ...glConst,
    getExtension: (): any => ({}),
    blitFramebuffer: (): void => {},
    checkFramebufferStatus: (): number => 1,
    bindFramebuffer(): void {}, bindTexture(): void {}, activeTexture(): void {},
    viewport(): void {}, useProgram(): void {}, uniform1i(): void {}, uniform4f(): void {}, uniform4fv(): void {},
    deleteProgram(): void {}, deleteShader(): void {},
    uniformMatrix4fv(): void {},
  };
  const fbo: any = (id: string): any => ({ fbo: { id }, colorTex: { id: id + "-c" }, depthTex: { id: id + "-d" } });
  const ctx: any = makeSandbox({
    createScenePostFBO: (_g: any, _w: number, _h: number): any => fbo("hist" + Math.random()),
    disposeScenePostFBO(): void {},
    createScenePostProgram: (): any => ({ program: {}, vertexShader: {}, fragmentShader: {} }),
    sceneWaterUniformLocation: (): any => ({}),
    drawSceneFullscreenQuad(): void {},
    createSceneWebGLMotionVectors: (): any => ({
      reset(): void {}, begin(): void {}, update(): void {}, bindResolve(): void {}, dispose(): void {},
    }),
    sceneInvertOrthonormalView: (view: Float32Array): Float32Array => {
      const inv: Float32Array = new Float32Array(16);
      inv.set(view);
      inv[12] = -(view[0] * view[12] + view[1] * view[13] + view[2] * view[14]);
      inv[13] = -(view[4] * view[12] + view[5] * view[13] + view[6] * view[14]);
      inv[14] = -(view[8] * view[12] + view[9] * view[13] + view[10] * view[14]);
      return inv;
    },
    sceneNumber: (v: any, f: any): number => (Number.isFinite(Number(v)) ? Number(v) : f),
    sceneWebGLTAAResolveSource: (): string => "",
    SCENE_POST_CUSTOM_POST: "customPost",
  });
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  loadInto(ctx, "client/runtime/scene3d/taa-gl.ts");
  loadInto(ctx, "client/runtime/scene3d/webgl-postfx.ts");
  const history: any = ctx.createSceneTemporalHistory(gl, ctx.sceneWebGLTemporalHost(gl, {
    vao: {}, getProgram: ctx.createScenePostProgram, beginPostPass() {}, bindPostTexture() {}, clearPostTextureBindings() {},
  }));
  const effects: any[] = [{ kind: "taa" }];
  const runPrepare: any = (view: Float32Array, proj: Float32Array): boolean => {
    sandboxNow += 16;
    return history.prepare(effects, { width: 64, height: 64 }, proj, view, true, null);
  };
  const source: any = { fbo: {}, depthTex: { id: "scene-depth" } };
  runPrepare(identityView(), perspective(1.2));
  history.resolve({ id: "scene" }, source, effects[0], { projection: perspective(1.2), view: identityView() });
  assert.equal(history.valid(), true, "GL history valid after first resolve");
  assert.equal(history.resetCount(), 0);
  for (let i: number = 0; i < 32; i++) {
    runPrepare(identityView(), perspective(1.2));
    assert.equal(history.valid(), true, "static GL frame " + i + " keeps history");
    history.resolve({ id: "scene" }, source, effects[0], { projection: perspective(1.2), view: identityView() });
  }
  assert.equal(history.resetCount(), 0);
  runPrepare(identityView(), perspective(2.4));
  assert.equal(history.valid(), false, "GL FOV change invalidates history");
  assert.equal(history.resetReason(), "projection-change");
  runPrepare(viewAt(9, 1, 0), perspective(2.4));
  assert.equal(history.resetReason(), "camera-cut");
  history.dispose();
});

// ---------------------------------------------------------------------------
// Round-2 regressions: WebGL2 jittered previous projection, precompiled
// graph validation, usage-by-operation, bundle-camera TAAU, full chain.
// ---------------------------------------------------------------------------

test("webgl temporal resolve reprojects with the previous rendered (jittered) projection, same object through prepare and resolve", (): void => {
  sandboxNow = 0;
  const matrices: Record<string, Float32Array> = {};
  const jitterUniforms: number[][] = [];
  const motionMatrices: Float32Array[][] = [];
  const glConst: Record<string, number> = { FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 1, TEXTURE0: 0, TEXTURE_2D: 2 };
  const gl: any = {
    ...glConst,
    getExtension: (): any => ({}),
    blitFramebuffer: (): void => {},
    checkFramebufferStatus: (): number => 1,
    bindFramebuffer(): void {}, bindTexture(): void {}, activeTexture(): void {},
    viewport(): void {}, useProgram(): void {}, uniform1i(): void {},
    uniform4f(): void {},
    uniform4fv(_loc: any, data: Float32Array): void { jitterUniforms.push(Array.from(data)); },
    deleteProgram(): void {}, deleteShader(): void {},
    uniformMatrix4fv(loc: any, _transpose: boolean, data: Float32Array): void {
      matrices[String(loc)] = new Float32Array(data);
    },
  };
  const fbo: any = (id: string): any => ({ fbo: { id }, colorTex: { id: id + "-c" }, depthTex: { id: id + "-d" } });
  const ctx: any = makeSandbox({
    createScenePostFBO: (_g: any, _w: number, _h: number): any => fbo("hist" + Math.random()),
    disposeScenePostFBO(): void {},
    createScenePostProgram: (): any => ({ program: {}, vertexShader: {}, fragmentShader: {} }),
    sceneWaterUniformLocation: (_g: any, _p: any, name: string): string => name,
    drawSceneFullscreenQuad(): void {},
    createSceneWebGLMotionVectors: (): any => ({
      reset(): void {}, begin(): void {}, bindResolve(): void {}, dispose(): void {},
      update(_bundle: any, _helpers: any, _depth: any, mats: Float32Array[]): void {
        motionMatrices.push(mats.map((m: Float32Array): Float32Array => new Float32Array(m)));
      },
    }),
    sceneInvertOrthonormalView: (view: Float32Array): Float32Array => {
      const inv: Float32Array = new Float32Array(16);
      inv.set(view);
      inv[12] = -(view[0] * view[12] + view[1] * view[13] + view[2] * view[14]);
      inv[13] = -(view[4] * view[12] + view[5] * view[13] + view[6] * view[14]);
      inv[14] = -(view[8] * view[12] + view[9] * view[13] + view[10] * view[14]);
      return inv;
    },
    sceneNumber: (v: any, f: any): number => (Number.isFinite(Number(v)) ? Number(v) : f),
    sceneWebGLTAAResolveSource: (): string => "",
    SCENE_POST_CUSTOM_POST: "customPost",
  });
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  loadInto(ctx, "client/runtime/scene3d/taa-gl.ts");
  loadInto(ctx, "client/runtime/scene3d/webgl-postfx.ts");
  const history: any = ctx.createSceneTemporalHistory(gl, ctx.sceneWebGLTemporalHost(gl, {
    vao: {}, getProgram: ctx.createScenePostProgram, beginPostPass() {}, bindPostTexture() {}, clearPostTextureBindings() {},
  }));
  const effects: any[] = [{ kind: "taa" }];
  const source: any = { fbo: {}, depthTex: { id: "scene-depth" } };
  // One projection array reused every frame, exactly as the renderer does:
  // the camera rewrites it, prepare jitters it in place, resolve reads it.
  const proj: Float32Array = perspective(1.2);
  const frameOnce: any = (): any => {
    sandboxNow += 16;
    const valid: boolean = history.prepare(effects, { width: 64, height: 64 }, proj, identityView(), true, null);
    const rendered: Float32Array = new Float32Array(proj);
    history.motion({}, {}, null);
    history.resolve({ id: "scene" }, source, effects[0], { projection: proj, view: identityView() });
    return { valid, rendered, previous: new Float32Array(matrices["u_previousProjection"] as Float32Array) };
  };
  const first: any = frameOnce();
  assert.equal(first.valid, false, "first frame seeds history");
  const second: any = frameOnce();
  assert.equal(second.valid, true, "second frame has history");
  assert.notEqual(second.rendered[8], 0, "prepare jittered the shared projection in place (element 8)");
  const third: any = frameOnce();
  assert.equal(third.valid, true, "third frame keeps history");
  assert.notEqual(third.rendered[8], second.rendered[8], "successive frames take different jitter phases");
  assert.deepEqual(Array.from(third.previous), Array.from(second.rendered),
    "resolve receives the previous rendered (jittered) projection");
  const motionPrevious: Float32Array = motionMatrices[motionMatrices.length - 1][2] as Float32Array;
  assert.deepEqual(Array.from(motionPrevious), Array.from(second.rendered),
    "motion-vector pass receives the previous rendered (jittered) projection");
  // Invalidation still compares the unjittered snapshot: a doubled FOV on
  // the same array resets even though jitter touched elements 8/9/12/13.
  proj.set(perspective(2.4));
  sandboxNow += 16;
  assert.equal(history.prepare(effects, { width: 64, height: 64 }, proj, identityView(), true, null), false,
    "FOV change on the shared array invalidates history");
  assert.equal(history.resetReason(), "projection-change");
  history.dispose();
});

test("rendergraph validates precompiled plans and direct executor construction, and rejects unknown access", (): void => {
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  const api: any = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;
  const gpu: MockGpu = makeMockGpu();
  const baseSpec: any = {
    targets: [
      { name: "history", format: "rgba16float", lifetime: "external", externalAccess: "read-only", usage: ["texture-binding"], scale: 1 },
      { name: "step", format: "rgba16float", usage: ["render-attachment", "texture-binding"], scale: 1 },
    ],
    passes: [
      { name: "bloom", kind: "render", edges: [{ target: "history", access: "read" }, { target: "step", access: "write" }] },
    ],
    outputs: ["step"],
  };
  const good: any = api.compile(baseSpec, 64, 64);
  // Precompiled round-trip: tamper the compiled plan so bloom writes history.
  const tamperedPrebuilt: any = JSON.parse(JSON.stringify(good));
  delete tamperedPrebuilt.rawSpec;
  tamperedPrebuilt.orderedPasses[0].pass.edges.push({ target: "history", access: "write" });
  assert.throws((): any => api.compile(tamperedPrebuilt, 64, 64), /read-only/,
    "precompiled plan writing a read-only imported target must be rejected");
  const tamperedDirect: any = JSON.parse(JSON.stringify(good));
  delete tamperedDirect.rawSpec;
  tamperedDirect.orderedPasses[0].pass.edges.push({ target: "history", access: "write" });
  assert.throws((): any => api.createExecutor(gpu.device, tamperedDirect), /read-only/,
    "direct executor construction must validate ownership too");
  // Unknown access values are malformed edges, on every entry path.
  assert.throws((): any => api.compile({
    targets: baseSpec.targets,
    passes: [{ name: "bloom", kind: "render", edges: [{ target: "history", access: "attachment" }, { target: "step", access: "write" }] }],
    outputs: ["step"],
  }, 64, 64), /unknown access/, "compile rejects an unknown edge access");
  const badAccessPrebuilt: any = JSON.parse(JSON.stringify(good));
  delete badAccessPrebuilt.rawSpec;
  badAccessPrebuilt.orderedPasses[0].pass.edges[0].access = "sample";
  assert.throws((): any => api.compile(badAccessPrebuilt, 64, 64), /unknown access/,
    "precompiled path rejects an unknown edge access");
  assert.throws((): any => api.createExecutor(gpu.device, badAccessPrebuilt), /unknown access/,
    "executor path rejects an unknown edge access");
});

test("rendergraph validates usage by the operation actually encoded", (): void => {
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  const api: any = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;
  // Render pass writing a storage-only texture: not a render attachment.
  assert.throws((): any => api.compile({
    targets: [{ name: "storage-only", format: "rgba16float", width: 64, height: 64, usage: ["storage-binding"] }],
    passes: [{ name: "draw", kind: "render", edges: [{ target: "storage-only", access: "write" }] }],
    outputs: ["storage-only"],
  }, 64, 64), /render-attachment/, "render destination needs render-attachment usage");
  // Compute pass writing a render-only texture: not a storage binding.
  assert.throws((): any => api.compile({
    targets: [{ name: "render-only", format: "rgba16float", width: 64, height: 64, usage: ["render-attachment", "texture-binding"] }],
    passes: [{ name: "accum", kind: "compute", edges: [{ target: "render-only", access: "write" }] }],
    outputs: ["render-only"],
  }, 64, 64), /storage-binding/, "compute write needs storage-binding usage");
  // The matching ends compile: render->render-attachment, compute->storage.
  assert.ok(api.compile({
    targets: [{ name: "drawn", format: "rgba16float", width: 64, height: 64, usage: ["render-attachment", "texture-binding"] }],
    passes: [{ name: "draw", kind: "render", edges: [{ target: "drawn", access: "write" }] }],
    outputs: ["drawn"],
  }, 64, 64).orderedPasses.length === 1, "render write to render-attachment compiles");
  assert.ok(api.compile({
    targets: [{ name: "stored", format: "rgba16float", width: 64, height: 64, usage: ["storage-binding", "texture-binding"] }],
    passes: [{ name: "accum", kind: "compute", edges: [{ target: "stored", access: "write" }] }],
    outputs: ["stored"],
  }, 64, 64).orderedPasses.length === 1, "compute write to storage-binding compiles");
  // Logical copy passes (post chain) may write copy-dst-only targets and
  // read copy-src-only targets.
  assert.ok(api.compile({
    targets: [
      { name: "src", format: "rgba16float", width: 64, height: 64, usage: ["copy-src"] },
      { name: "dst", format: "rgba16float", width: 64, height: 64, usage: ["copy-dst"] },
    ],
    passes: [{ name: "blit", kind: "copy", edges: [{ target: "src", access: "read" }, { target: "dst", access: "write" }] }],
    outputs: ["dst"],
  }, 64, 64).orderedPasses.length === 1, "copy pass honours copy-src/copy-dst usages");
});

test("taau renderTAAUFrame resolves bundle-only camera view, projection and offset together", (): void => {
  sandboxNow = 0;
  const gpu: MockGpu = makeMockGpu();
  const ctx: any = makeSandbox({});
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  loadInto(ctx, "client/runtime/scene3d/taau-wgpu.ts");
  const api: any = ctx.window.__gosx_scene3d_taau_wgpu_api;
  const sceneTex: any = gpu.device.createTexture({ label: "scene", size: [64, 64, 1], format: "rgba16float", usage: 0x14 });
  const depthTex: any = gpu.device.createTexture({ label: "depth", size: [64, 64, 1], format: "depth32float", usage: 4 });
  const encoder: any = gpu.device.createCommandEncoder({ label: "taau-bundle" });
  const bundleCam: any = { view: viewAt(0.25, 1, 0), projection: perspective(1.2) };
  const owner: any = {};
  const frameWith: any = (cam: any): any => {
    sandboxNow += 16;
    // No ctx.view / ctx.projection at all: only the bundle camera carries them.
    // A bogus packed offset on ctx must not leak into bundle-projection jitter.
    return api.renderTAAUFrame({
      device: gpu.device, owner, encoder,
      colorView: sceneTex.createView(), depthView: depthTex.createView(),
      outputWidth: 64, outputHeight: 64, renderWidth: 64, renderHeight: 64,
      projectionOffset: 16, bundle: { camera: cam }, nowMs: sandboxNow, config: { enableRCAS: true },
    });
  };
  const first: any = frameWith(bundleCam);
  assert.equal(first.rendered, true, "bundle-camera frame renders");
  for (let i = 1; i <= 32; i++) {
    const result: any = frameWith(bundleCam);
    assert.ok(result.historyValid);
    assert.deepEqual(bundleCam.projection, perspective(1.2), "bundle projection stays unjittered");
    const [jx, jy] = api.haltonJitter(i, result.jitterPhases, 64, 64);
    near(result.projection[8], -jx);
    near(result.projection[9], -jy);
    const params = taauUpload(gpu);
    near(params[40], jx); near(params[41], jy);
    near(params[0], 1 / 1.2); near(params[16], 1.2); near(params[28], -0.25 * 1.2);
  }
  bundleCam.projection = perspective(2.4);
  const fov: any = frameWith(bundleCam);
  assert.equal(fov.historyValid, false, "bundle-only FOV change invalidates history");
  assert.equal(fov.resetReason, "projection-change", "bundle FOV reset reason recorded");
  assert.equal(fov.stats.resets, 1);
  bundleCam.projection = perspective(2.4);
  bundleCam.view = viewAt(10, 1, 0);
  const cut: any = frameWith(bundleCam);
  assert.equal(cut.historyValid, false, "bundle-only camera cut invalidates history");
  assert.equal(cut.resetReason, "camera-cut", "bundle cut reset reason recorded");
  assert.equal(cut.stats.resets, 2);
  api.disposeTAAUResources(owner);
});

for (const missing of ["encoder", "colorView", "depthView"]) {
  test(`standalone TAAU cancels a frame missing ${missing} after a successful resolve`, () => {
    const { device, recordedPasses } = makeMockGpu();
    const ctx = makeSandbox({});
    for (const file of ["temporal-camera", "taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
    const api = ctx.__gosx_scene3d_taau_wgpu_api;
    const frame = { device, encoder: device.createCommandEncoder({}), width: 64, height: 64,
      colorView: device.createTexture({ size: [64, 64] }).createView(),
      depthView: device.createTexture({ size: [64, 64] }).createView(), nowMs: 16 };
    const first = api.renderTAAUFrame(frame);
    assert.ok(first.rendered && first.outputView && first.reactiveView && first.dilatedVelocityView);
    const count = recordedPasses.length;
    const failed = api.renderTAAUFrame({ ...frame, [missing]: undefined, nowMs: 32 });
    assert.equal(failed.rendered, false);
    assert.equal(failed.controller, first.controller);
    assert.equal(failed.outputView, null);
    assert.equal(failed.reactiveView, null);
    assert.equal(failed.dilatedVelocityView, null);
    assert.equal(failed.controller.outputTexture(), null);
    assert.equal(failed.stats.taaActive, 0);
    assert.equal(failed.stats.taauActive, 0);
    assert.equal(failed.stats.frameIndex, first.stats.frameIndex);
    assert.equal(failed.controller.resolve(frame.encoder, frame), false);
    assert.equal(recordedPasses.length, count);
    const recovered = api.renderTAAUFrame({ ...frame, nowMs: 48 });
    assert.ok(recovered.rendered && recovered.historyValid);
    assert.equal(recovered.stats.frameIndex, first.stats.frameIndex + 1);
    api.disposeTAAUResources(device);
  });
}

test("TAAU uses the packed segment when the frame and retained camera share a projection", () => {
  const gpu = makeMockGpu(), ctx = makeSandbox({});
  for (const file of ["temporal-camera", "taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
  const api = ctx.__gosx_scene3d_taau_wgpu_api;
  const packed = new Float32Array(32);
  packed.set(perspective(3));
  const camera = { view: viewAt(0.25, 1, 0), projection: packed, viewProjection: identityView() };
  const encoder = gpu.device.createCommandEncoder({});
  for (const [i, scale] of [1, 1, 2].entries()) {
    packed.set(perspective(scale), 16);
    const original = packed.slice();
    const info = api.renderTAAUFrame({ device: gpu.device, encoder, colorView: {}, depthView: {},
      width: 64, height: 64, renderScale: 1, bundle: { camera },
      projection: i === 1 ? packed.subarray(0) : packed, projectionOffset: 16, nowMs: i * 16 });
    assert.ok(info.rendered);
    assert.deepEqual(packed, original);
    assert.deepEqual(info.projection.subarray(0, 16), original.subarray(0, 16));
    near(info.projection[24], -info.jitter[0]);
    near(info.projection[25], -info.jitter[1]);
    const params = taauUpload(gpu);
    near(params[0], 1 / scale);
    const vp = multiply(perspective(scale), camera.view);
    multiply(params.subarray(0, 16), vp).forEach((value, index) => near(value, index % 5 ? 0 : 1));
    if (i) near(params[28], -0.25);
    assert.equal(info.historyValid, i === 1);
    if (i === 2) assert.equal(info.resetReason, "projection-change");
  }
  api.disposeTAAUResources(gpu.device);
});

test("failed explicit TAAU preparation cancels a pending resolve when compute disappears", () => {
  const gpu = makeMockGpu(), ctx = makeSandbox({});
  for (const file of ["temporal-camera", "taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
  const ctrl = ctx.__gosx_scene3d_taau_wgpu_api.createTAAUController(gpu.device);
  const frame = { width: 64, height: 64, colorView: {}, depthView: {} };
  assert.ok(ctrl.beginFrame(frame));
  delete gpu.device.createComputePipeline;
  assert.equal(ctrl.prepare(64, 64, 64, 64), false);
  assert.equal(ctrl.stats().taauActive, 0);
  assert.equal(ctrl.resolve(gpu.device.createCommandEncoder({}), frame), false);
  assert.equal(gpu.recordedPasses.length, 0);
  ctrl.dispose();
});

test("TAAU preparation failure cancels pending work before jitter and selects the legacy path", () => {
  const gpu = makeMockGpu(), ctx = makeSandbox({});
  for (const file of ["temporal-camera", "taau-wgpu", "webgpu-postfx"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
  const device = gpu.device, encoder = device.createCommandEncoder({});
  const api = ctx.__gosx_scene3d_taau_wgpu_api;
  const frame = { device, encoder, postProcessing: true, perspective: true, width: 64, height: 64,
    renderWidth: 64, renderHeight: 64, outputWidth: 64, outputHeight: 64, projection: perspective(1),
    colorView: {}, depthView: {}, view: identityView(), applyJitter: true };
  const controller = api.createTAAUController(device);
  assert.ok(controller.beginFrame({ ...frame, applyJitter: false }));
  const compute = device.createComputePipeline;
  delete device.createComputePipeline;
  assert.equal(controller.beginFrame(frame), null);
  assert.equal(controller.resolve(encoder, frame), false);
  const failed = api.renderTAAUFrame(frame);
  assert.equal(failed.rendered, false);
  assert.equal(failed.outputView, null);
  assert.equal(failed.reactiveView, null);
  assert.equal(failed.dilatedVelocityView, null);
  assert.deepEqual(frame.projection, perspective(1));
  const effects = [{ kind: "taau" }, { kind: "bloom" }];
  const legacy: string[] = [];
  ctx.wgpuPostfxModule = (_name: string, inert: any) => ({
    ...inert,
    prepare(chain: any) { assert.equal(chain, effects); legacy.push("prepare"); },
    beginFrame(chain: any) { legacy.push(chain[0].kind); return false; },
  });
  const taa = ctx.wgpuPostfxTemporalAA(() => ({ device }));
  taa.prepare(effects, true, 1);
  assert.equal(taa.beginFrame(effects, frame), false);
  assert.deepEqual(legacy, ["prepare", "taau"]);
  assert.deepEqual(frame.projection, perspective(1));
  assert.equal(taa.stats().taauActive, 0);
  assert.equal(taa.taau().stats().taauActive, 0);
  assert.equal(taa.resolve(encoder, effects, frame), effects);
  assert.equal(taa.reconstructedView(), null);
  assert.equal(gpu.recordedPasses.length, 0);
  device.createComputePipeline = compute;
  assert.equal(taa.beginFrame(effects, frame), true);
  assert.equal(taa.resolve(encoder, effects, frame).length, 1);
  assert.equal(taa.stats().taauActive, 1);
  assert.ok(taa.reconstructedView());
  delete device.createComputePipeline;
  frame.projection = perspective(1);
  assert.equal(taa.beginFrame(effects, frame), false);
  assert.deepEqual(frame.projection, perspective(1));
  assert.equal(taa.stats().taauActive, 0);
  assert.equal(taa.taau().outputView(), null);
  taa.dispose();
  controller.dispose();
  api.disposeTAAUResources(device);
});

test("real TAAU post chain protects both history slots across camera changes, resize and direct presentation", () => {
  const { ctx, gpu, device, encoder } = postFixture();
  for (const file of ["temporal-camera", "taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
  for (const rcas of [true, false]) for (const direct of [true, false]) {
    const taa = ctx.wgpuPostfxTemporalAA(() => ({ device }));
    const post = ctx.wgpuCreatePostProcessor(device, "bgra8unorm");
    const effects = [{ kind: "taau", enableRCAS: rcas, renderScale: 0.5 },
      { kind: "bloom", scale: 1 }, { kind: "colorGrade" }, { kind: "toneMapping" }];
    device.__gosxPipelineGuard.disabled = new Set(direct ? [] : ["directOutput"]);
    let now = 0;
    const step = (view: Float32Array, scale = 1.2, size = 64): any => {
      gpu.recordedPasses.length = 0;
      const output = size * 2;
      now += 16;
      const frame = { ...post.getSceneTarget(size, size), width: size, height: size, outputWidth: output, outputHeight: output,
        projection: perspective(scale), view, perspective: true, postProcessing: true, samples: 1, now };
      assert.ok(taa.beginFrame(effects, frame));
      const chain = taa.resolve(encoder, effects, frame);
      assert.deepEqual(chain.map((e: any) => e.kind), ["bloom", "colorGrade", "toneMapping"]);
      const reconstructedColor = taa.reconstructedView();
      const history = gpu.createdTextures.filter(t => t.label.startsWith("gosx-taau-history-") && !t.destroyed);
      assert.equal(history.length, 2);
      assert.equal(history.includes(reconstructedColor.texture), !rcas);
      const final = device.createTexture({ size: [output, output], format: "bgra8unorm", usage: 16 }).createView();
      const before = gpu.recordedPasses.length;
      const reconstructedTexture = taa.reconstructedTexture(), canvasTexture = final.texture;
      assert.equal(reconstructedTexture, reconstructedColor.texture);
      post.apply(encoder, chain, size, size, output, output, final, {}, { reconstructedColor, reconstructedTexture, canvasTexture, lights: [], samples: 1 });
      assert.ok(post.renderGraphStats()?.slotCount);
      const passes = gpu.recordedPasses.slice(before);
      assert.equal(passes.length, direct ? 6 : 7);
      const dest = (i: number): any => passes[i].attachments[0];
      for (const [i, pass] of passes.entries()) {
        const entries = pass.bindGroup.entries;
        assert.equal(entries[0].resource, i === 0 || i === 3 ? reconstructedColor : dest(i - 1));
        for (const attachment of pass.attachments) {
          assert.ok(!history.includes(attachment.texture));
          assert.ok(!entries.some((e: any) => e.resource?.texture === attachment.texture));
          assert.equal(attachment.texture.width, output);
          assert.ok(!attachment.texture.destroyed);
        }
      }
      assert.equal(passes[3].bindGroup.entries[2].resource, dest(2));
      assert.equal(dest(passes.length - 1), final);
      final.texture.destroy();
      return taa.stats();
    };
    for (let i = 0; i < 32; i++) assert.equal(step(identityView()).taaResets, 0);
    assert.equal(step(viewAt(0.05, 1, 0)).taaResets, 0);
    const rotated = viewAt(0.05, Math.cos(0.01), Math.sin(0.01));
    assert.equal(step(rotated).taaResets, 0);
    assert.equal(step(rotated, 2.4).taaResetReason, "projection-change");
    const resized = step(rotated, 2.4, 32);
    assert.equal(resized.taaResetReason, "resize");
    assert.equal(resized.taaResets, 2);
    assert.equal(step(rotated, 2.4, 32).taaResets, 2);
    taa.dispose();
    post.dispose();
  }
});

function near(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-5, String(actual) + " != " + expected);
}

function taauUpload(gpu: MockGpu): Float32Array {
  return gpu.recordedPasses.findLast((p: any): boolean => p.label.endsWith("dilate")).bindGroup.entries[0].resource.buffer.upload;
}

function transform(m: Float32Array, p: number[]): number[] {
  return p.map((_, i) => p.reduce((sum, x, j) => sum + x * m[i + 4 * j]!, 0));
}

function multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let i = 0; i < 16; i += 4) out.set(transform(a, Array.from(b.subarray(i, i + 4))), i);
  return out;
}

test("TAAU static-world velocity is zero through all phases and tracks translation and yaw", (): void => {
  const gpu = makeMockGpu(), ctx = makeSandbox({});
  for (const file of ["temporal-camera", "taau-wgpu", "webgpu-postfx"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
  const taa = ctx.wgpuPostfxTAAU(() => ({ device: gpu.device }));
  const encoder = gpu.device.createCommandEncoder({});
  const proj = perspective(1.2), point = [0.25, 0.1, -2, 1];
  let previous = proj;
  for (let i = 0; i <= 34; i++) {
    const yaw = i === 34 ? 0.03 : 0;
    const view = viewAt(i >= 33 ? 0.1 : 0, Math.cos(yaw), Math.sin(yaw));
    const packed = new Float32Array(32);
    packed.set(proj, 16);
    const vp = multiply(proj, view);
    const frame = { width: 64, height: 64, outputWidth: 128, outputHeight: 128, projection: packed, projectionOffset: 16,
      view, viewProjection: vp.slice(), colorView: {}, depthView: {}, now: i * 16 };
    const info = taa.beginFrame(frame, { renderScale: 0.5 });
    assert.equal(info.jitterPhases, 32);
    // The renderer overwrites this scratch matrix after jitter and before resolve.
    frame.viewProjection.set(multiply(packed.subarray(16), view));
    assert.ok(taa.resolve(encoder, frame));
    if (!i) continue;
    const u = taauUpload(gpu);
    const clip = transform(frame.viewProjection, point);
    const ndc = [clip[0]! / clip[3]! - u[40]!, clip[1]! / clip[3]! - u[41]!, clip[2]! / clip[3]!, 1];
    const world = transform(u.subarray(0, 16), ndc);
    const prior = transform(u.subarray(16, 32), world);
    const expected = transform(previous, point), current = transform(vp, point);
    for (const axis of [0, 1]) {
      const scale = axis === 0 ? 32 : -32;
      near((prior[axis]! / prior[3]! - ndc[axis]!) * scale,
        (expected[axis]! / expected[3]! - current[axis]! / current[3]!) * scale);
    }
    previous = vp;
  }
  const shader = ctx.__gosx_scene3d_taau_wgpu_api.WGSL_TAAU_DILATE_VELOCITY_CS;
  assert.match(shader, /let ndc = .* - params\.jitter\.xy/);
  assert.match(shader, /mv = \(pc\.xy \/ pc\.w - ndc\) \* vec2f\(0\.5, -0\.5\)/);
  taa.dispose();
});

test("TAAU failed resolves keep the last written camera and timestamp until recovery", (): void => {
  const ctx = makeSandbox({}), gpu = makeMockGpu();
  loadInto(ctx, "client/runtime/scene3d/temporal-camera.ts");
  loadInto(ctx, "client/runtime/scene3d/taau-wgpu.ts");
  const ctrl = ctx.__gosx_scene3d_taau_wgpu_api.createTAAUController(gpu.device);
  const encoder = gpu.device.createCommandEncoder({});
  const step = (i: number, x: number, write: boolean): any => {
    const frame = { renderWidth: 64, renderHeight: 64, outputWidth: 64, outputHeight: 64,
      colorView: {}, depthView: {}, projection: perspective(1), viewProjection: perspective(1), view: viewAt(x, 1, 0), nowMs: i * 16 };
    const info = ctrl.beginFrame(frame);
    assert.equal(ctrl.resolve(write ? encoder : null, frame), write);
    return info;
  };
  step(0, 0, true);
  for (let i = 1; i < 20; i++) step(i, 0.2 * i, false);
  assert.equal(step(20, 4, true).resetReason, "camera-cut");
  assert.ok(step(21, 4.1, true).historyValid);
  for (let i = 22; i < 40; i++) step(i, 4.1, false);
  assert.equal(step(40, 4.1, true).resetReason, "gap");
  assert.equal(ctrl.stats().resets, 2);
  assert.ok(step(41, 4.1, true).historyValid);
  ctrl.dispose();
});

function graphFixture(): any {
  const ctx = makeSandbox({}), gpu = makeMockGpu();
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  const api = ctx.__gosx_scene3d_rendergraph_wgpu_api;
  const plan = api.compile({
    targets: [{ name: "history", lifetime: "external", externalAccess: "read-only" }, { name: "step" },
      { name: "out", lifetime: "external", externalAccess: "writable" }],
    passes: [{ name: "grade", edges: [{ target: "history", access: "read" }, { target: "step", access: "write" }] },
      { name: "present", edges: [{ target: "step", access: "read" }, { target: "out", access: "write" }] }],
    outputs: ["out"],
  }, 64, 64);
  delete plan.rawSpec;
  return { gpu, api, plan };
}

test("rendergraph rebuilds untrusted slot usages and lifetime assignments", (): void => {
  const { gpu, api, plan } = graphFixture();
  plan.aliasedSlots[0].usage = ["texture-binding"];
  plan.lifetimes.find((lt: any) => lt.name === "step").aliasedSlot = 99;
  for (const input of [plan, api.compile(plan)]) {
    const exec = api.createExecutor(gpu.device, input);
    assert.equal(exec.getTexture("step")?.usage, 20);
    exec.dispose();
  }
});

for (const mode of ["setExternal", "frame"]) {
  test("rendergraph validates imported texture usage via " + mode + " before encoding", () => {
    const { gpu, api, plan } = graphFixture();
    const exec = api.createExecutor(gpu.device, plan), encoder = gpu.device.createCommandEncoder({});
    const bind = (name: string, binding: any): void => {
      if (mode === "setExternal") exec.setExternal(name, binding);
      else exec.execute(encoder, { external: { [name]: binding } });
    };
    const sampled = gpu.device.createTexture({ size: [64, 64], usage: 4 });
    const destination = gpu.device.createTexture({ size: [64, 64], usage: 16 });
    exec.setExternal("history", { view: {}, texture: { usage: 4 } });
    exec.setExternal("out", { view: {}, texture: destination });
    assert.throws(() => bind("out", { view: {}, texture: sampled }), /usage|render-attachment/);
    assert.throws(() => bind("out", { view: sampled.createView() }), /usage|render-attachment/);
    assert.throws(() => bind("out", { view: sampled.createView(), texture: destination }), /mismatch|usage/);
    assert.throws(() => bind("out", { view: {} }), /texture|usage/);
    assert.throws(() => bind("out", { view: {}, texture: { usage: 0 } }), /usage/);
    assert.throws(() => bind("out", { view: null, texture: destination }), /view|binding/);
    assert.throws(() => bind("history", { view: {}, texture: { usage: 16 } }), /usage|texture-binding/);
    assert.equal(gpu.recordedPasses.length, 0);
    const valid = { view: {}, texture: {} }; // Known identity, opaque usage.
    bind("out", valid);
    if (mode === "setExternal") exec.execute(encoder);
    assert.equal(gpu.recordedPasses.length, 2);
    assert.equal(gpu.recordedPasses[1].attachments[0], valid.view);
    exec.dispose();
  });
}

test("rendergraph checks all required imports before the first pass, excluding skipped work", () => {
  const { gpu, api, plan } = graphFixture();
  const exec = api.createExecutor(gpu.device, plan), encoder = gpu.device.createCommandEncoder({});
  assert.throws(() => exec.execute(encoder), /missing.*history/);
  exec.setExternal("history", { view: {}, texture: { usage: 4 } });
  assert.throws(() => exec.execute(encoder), /missing.*out/);
  assert.equal(gpu.recordedPasses.length, 0);
  assert.equal(exec.execute(encoder, { skipPasses: { present: true } }).passCount, 1);
  exec.dispose();
});

test("rendergraph encodes the validated frame bindings even if an earlier handler changes an override", () => {
  const { gpu, api, plan } = graphFixture();
  const exec = api.createExecutor(gpu.device, plan);
  const history = gpu.device.createTexture({ size: [64, 64], usage: 4 }).createView();
  const output = gpu.device.createTexture({ size: [64, 64], usage: 16 }).createView();
  const external = { history: { view: history, texture: history.texture }, out: { view: output, texture: output.texture } };
  exec.execute(gpu.device.createCommandEncoder({}), { external, handlers: {
    grade() { external.out.view = history; },
  } });
  assert.equal(gpu.recordedPasses[1].attachments[0], output);
  exec.dispose();
});

for (const override of ["step", "out", "unknown"]) {
  test("rendergraph rejects executor and frame overrides of " + override + " with history", (): void => {
    const { gpu, api, plan } = graphFixture();
    const exec = api.createExecutor(gpu.device, plan);
    const texture = gpu.device.createTexture({ size: [64, 64, 1], usage: 20 });
    const history = { view: texture.createView(), texture };
    assert.throws(() => exec.setExternal("history", { view: exec.getView("step") }), /alias/);
    exec.setExternal("history", history);
    const encoder = gpu.device.createCommandEncoder({});
    for (const bad of [{ view: history.view }, { texture, view: texture.createView() }]) {
      assert.throws(() => exec.setExternal(override, bad), /external|alias/);
      assert.throws(() => exec.execute(encoder, { external: { [override]: bad } }), /external|alias/);
    }
    exec.setExternal("out", { view: {}, texture: { usage: 16 } });
    assert.throws(() => exec.execute(encoder, { external: { history: { view: exec.getView("out") } } }), /alias/);
    assert.equal(gpu.recordedPasses.length, 0);
    exec.dispose();
  });
}

function postFixture() {
  const gpu = makeMockGpu(), device = gpu.device;
  const ctx = makeSandbox({
    SCENE_POST_TONE_MAPPING: "toneMapping", SCENE_POST_COLOR_GRADE: "colorGrade", SCENE_POST_BLOOM: "bloom",
    SCENE_POST_SSAO: "ssao", SCENE_POST_DOF: "dof", SCENE_POST_FXAA: "fxaa", SCENE_POST_VIGNETTE: "vignette",
    SCENE_POST_CUSTOM_POST: "customPost", WGSL_POINTS_SHADE: "", WGSL_POINTS_UNIFORM_FIELDS: "",
    sceneNumber: (v: number, fallback: number) => v ?? fallback, sceneWebGPUToneMapMode: () => 0,
    sceneWebGPUPostFrameContext: (f: any) => f, renderTruth: () => ({ enabled: () => false }),
    createSceneWebGPUMipBloom: () => ({ dispose() {} }),
  });
  loadInto(ctx, "client/runtime/scene3d/rendergraph-wgpu.ts");
  const roster = JSON.parse(fs.readFileSync(path.join(here, "testdata/scene3d-renderer-architecture.json"), "utf8"));
  // With the post chain, and the backend shim that holds the shared helpers.
  const sources = [...new Set<string>(["bootstrap-src/16c3-scene-data-texture-shims.ts", ...roster.sourceSets.webgpu.sources, "../runtime/scene3d/webgpu-post.ts"])];
  vm.runInContext(sources.map((source: string) => transpile(path.join("client/js", source))).join("\n"), ctx);
  ctx.wgpuCreateValidatedPipeline = (_device: any, _kind: string, pipeline: any) => pipeline;
  device.__gosxPipelineGuard = { disabled: new Set() };
  const encoder = device.createCommandEncoder({});
  return { ctx, gpu, device, encoder };
}

for (const exposure of [false, true]) {
  test(`WBOIT → TAAU → bloom keeps textures alive through submission (auto-exposure ${exposure})`, () => {
    const { ctx, gpu, device, encoder } = postFixture();
    for (const file of ["temporal-camera", "taau-wgpu", "wboit-wgpu", "exposure-wgpu"])
      loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
    ctx.__gosx_scene3d_postfx_webgpu_api = { wboit: ctx.wgpuCreateWBOIT, autoExposure: ctx.wgpuCreateAutoExposure };
    const post = ctx.wgpuCreatePostProcessor(device, "bgra8unorm");
    const taa = ctx.wgpuPostfxTemporalAA(() => ({ device }));
    const autoExposure = ctx.wgpuPostfxAutoExposure(() => ({ device }));
    const target = post.getSceneTarget(32, 32);
    const final = device.createTexture({ size: [64, 64], format: "bgra8unorm", usage: 16 }).createView();
    device.__gosxPipelineGuard.canvasTexture = final.texture;
    ctx.wgpuDeferredCanvasView = () => final;
    ctx.wgpuLazyPostFrame = ctx.wgpuRenderNormalRoughnessPass = ctx.endGPUPassTimingFrame = () => {};
    const effects = [{ kind: "wboit" }, { kind: "taau", renderScale: 0.5 }, { kind: "bloom", scale: 1 }];
    assert.ok(taa.beginFrame(effects, { width: 32, height: 32, outputWidth: 64, outputHeight: 64,
      projection: perspective(1.2), view: identityView(), perspective: true, postProcessing: true, samples: 1, now: 16 }));
    post.wboitPass.beginAccumulationPass(encoder, target.depthView, 32, 32).end();
    ctx.encodeWebGPUPostAndFrameEnd({ drawState: {}, postProcessor: post, temporalAA: taa, autoExposure,
      pipelineGuard: device.__gosxPipelineGuard, telemetryState: { frameStats: {} }, uniformState: {} }, encoder, true, {
      bundle: { environment: exposure ? { autoExposure: {} } : {}, lights: [] }, now: 16,
      postTarget: target, postEffects: effects, depthView: target.depthView, samples: 1, wboitAccumulated: true,
      scaledW: 32, scaledH: 32, width: 64, height: 64, targetFormat: target.colorFormat,
    });
    const passes = gpu.recordedPasses;
    const pass = (name: string) => passes.find(p => p.label === name);
    const composite = pass("gosx-wboit-resolve").attachments[0];
    assert.equal(pass("gosx-taau-accumulate").bindGroup.entries[1].resource, composite);
    assert.equal(Boolean(pass("gosx-exposure-apply")), exposure);
    const last = pass(exposure ? "gosx-exposure-apply" : "gosx-taau-rcas");
    const bloom = passes.slice(passes.indexOf(last) + 1);
    assert.ok(bloom.length >= 4);
    assert.equal(bloom[0].bindGroup.entries[0].resource, exposure ? last.attachments[0] : taa.reconstructedView());
    assert.ok(post.renderGraphStats()?.slotCount);
    assert.equal(passes.at(-1).attachments[0], final);
    device.queue.submit([encoder.finish()]);
    for (const p of passes) {
      const views = [...(p.attachments ?? []), p.depthAttachment, ...(p.bindGroup?.entries ?? []).map((e: any) => e.resource)];
      for (const view of views) if (view?.texture)
        assert.equal(view.texture.destroyed, false, `${p.label} used destroyed texture ${view.texture.label}`);
    }
    if (exposure) post.getSceneTarget(48, 48);
    else post.trimTargets();
    assert.ok(composite.texture.destroyed);
    post.dispose();
    taa.dispose();
    autoExposure.dispose();
    final.texture.destroy();
  });
}

test("real WebGPU post dispatch protects the volumetric result through full-size bloom and presentation", (): void => {
  const { ctx, gpu, device, encoder } = postFixture();
  const draw = (input: any, output: any): any => {
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: output }] });
    pass.setBindGroup(0, { entries: [{ resource: input }] });
    pass.draw(3); pass.end();
    return output;
  };
  ctx.createSceneAtmospherePostWebGPU = () => ({ begin() {}, apply: (f: any) => draw(f.input, f.output), dispose() {} });
  ctx.wgpuPostfxVolumetrics = () => ({
    apply: (_enc: any, input: any, _depth: any, output: any) => !!draw(input, output), gridSize: () => [1, 1, 1], dispose() {},
  });
  const post = ctx.wgpuCreatePostProcessor(device, "bgra8unorm");
  const history = {}, final = {};
  for (const skip of [false, true]) for (const direct of [true, false]) {
    device.__gosxPipelineGuard.disabled = new Set(direct ? [] : ["directOutput"]);
    gpu.recordedPasses.length = 0;
    const effects = [{ kind: "atmosphere", volumetric: true }, ...(skip ? [{ kind: "bloom", source: "specular" }] : []),
      { kind: "bloom", scale: 1 }, { kind: "colorGrade" }, { kind: "toneMapping" }];
    post.apply(encoder, effects, 32, 32, 64, 64, final, {}, { reconstructedColor: history, reconstructedTexture: { usage: 4 }, canvasTexture: { usage: 16 }, lights: [], samples: 1 });
    const passes = gpu.recordedPasses;
    assert.equal(passes.length, direct ? 8 : 9);
    const output = (i: number): any => passes[i].attachments[0];
    const input = (i: number): any => passes[i].bindGroup.entries[0].resource;
    for (let i = 0; i < passes.length; i++) {
      assert.ok(output(i));
      assert.notEqual(output(i), history);
      assert.notEqual(output(i), input(i));
      assert.equal(input(i), i === 0 ? history : output(i === 5 ? 1 : i - 1));
    }
    for (const i of [2, 3, 4]) assert.notEqual(output(i), output(1), "bloom scratch overwrote the volumetric result");
    assert.equal(passes[5].bindGroup.entries[2].resource, output(4));
    assert.equal(output(passes.length - 1), final);
  }
  post.dispose();
});

test("external outputs without protected history allow opaque views and check available flags", () => {
  const { gpu, api } = graphFixture();
  const exec = api.createExecutor(gpu.device, api.compile({
    targets: [{ name: "out", lifetime: "external", externalAccess: "writable" }],
    passes: [{ name: "present", edges: [{ target: "out", access: "write" }] }],
    outputs: ["out"],
  }, 64, 64));
  const view = { get usage() { throw new Error("opaque view"); } };
  exec.setExternal("out", { view });
  assert.throws(() => exec.setExternal("out", { view: { usage: 4 } }), /render-attachment/);
  assert.throws(() => exec.setExternal("out", { view: { texture: { usage: 4 } } }), /render-attachment/);
  exec.execute(gpu.device.createCommandEncoder({}));
  assert.equal(gpu.recordedPasses[0].attachments[0], view);
  exec.dispose();
});

test("legacy outputs still need parent identity alongside protected history", () => {
  const { gpu, api, plan } = graphFixture();
  delete plan.targets.out.externalAccess;
  const exec = api.createExecutor(gpu.device, plan);
  const out = { view: {} }, history = { view: {}, texture: { usage: 20 } };
  assert.throws(() => exec.execute(gpu.device.createCommandEncoder({}), { external: { history, out } }), /texture identity/);
  exec.setExternal("history", history);
  assert.throws(() => exec.setExternal("out", out), /texture identity/);
  assert.equal(gpu.recordedPasses.length, 0);
  exec.dispose();
});

test("opaque sibling views require parent identity before encoding history and output", () => {
  const { gpu, api, plan } = graphFixture();
  const exec = api.createExecutor(gpu.device, plan), encoder = gpu.device.createCommandEncoder({});
  const texture = { usage: 20, createView: () => Object.freeze({}) };
  const history = { view: texture.createView(), texture }, out = { view: texture.createView(), texture };
  assert.throws(() => exec.execute(encoder, { external: { history: { view: history.view }, out } }), /texture/);
  assert.throws(() => exec.setExternal("history", { view: history.view }), /texture/);
  exec.setExternal("history", history);
  assert.throws(() => exec.setExternal("out", out), /alias/);
  assert.throws(() => exec.execute(encoder, { external: { out } }), /alias/);
  assert.equal(gpu.recordedPasses.length, 0);
  for (const cp of plan.orderedPasses) cp.pass.kind = "copy";
  const copy = api.createExecutor(gpu.device, plan);
  assert.throws(() => copy.execute(encoder, { external: { history, out: { view: out.view } } }), /texture/);
  exec.dispose(); copy.dispose();
});

for (const precompiled of [false, true]) {
  test("handlers cannot redirect later attachments from " + (precompiled ? "precompiled plans" : "raw specs"), () => {
    const { gpu, api, plan } = graphFixture();
    const spec = { targets: Object.values(plan.targets), passes: plan.orderedPasses.map((cp: any) => cp.pass) };
    const exec = api.createExecutor(gpu.device, precompiled ? plan : api.compile(spec));
    const history = { view: {}, texture: { usage: 20 } }, out = { view: {}, texture: { usage: 16 } };
    let seenPass: any;
    exec.execute(gpu.device.createCommandEncoder({}), { external: { history, out }, handlers: {
      grade({ pass }: any) {
        spec.passes[1].edges[1].target = "history";
        Reflect.set(exec.plan().orderedPasses[1].pass.edges[1], "target", "history");
        seenPass = pass;
      },
    } });
    assert.equal(gpu.recordedPasses[1].attachments[0], out.view);
    assert.ok(Object.isFrozen(seenPass) && Object.isFrozen(seenPass.edges) && Object.isFrozen(seenPass.edges[0]));
    assert.ok(Object.isFrozen(exec.plan().targets.history));
    exec.resize(128, 128);
    assert.ok(Object.isFrozen(exec.plan().orderedPasses));
    exec.dispose();
  });
}

test("post dispatch accepts only the guard's deferred canvas and checks acquired textures", () => {
  const { ctx, device, encoder, gpu } = postFixture();
  const guard = device.__gosxPipelineGuard;
  const errors: string[] = [];
  const post = ctx.wgpuCreatePostProcessor(device, "bgra8unorm", (message: string) => errors.push(message));
  const texture = { usage: 20, createView: () => Object.freeze({}) };
  const history = texture.createView();
  let acquired = 0;
  const canvas = { getCurrentTexture() { acquired++; return texture; } };
  const draw = (view: any) => post.apply(encoder, [{ kind: "toneMapping" }], 64, 64, 64, 64, view, {}, {
    reconstructedColor: history, reconstructedTexture: texture, canvasTexture: guard.canvasTexture, lights: [], samples: 1,
  });
  const placeholder = ctx.wgpuDeferredCanvasView(guard, canvas);
  draw(placeholder);
  assert.equal(acquired, 0);
  assert.equal(gpu.recordedPasses.at(-1).attachments[0], placeholder);
  const before = gpu.recordedPasses.length;
  assert.throws(() => draw({}), /texture/);
  guard.framePipelinesReady = true;
  assert.throws(() => draw(ctx.wgpuDeferredCanvasView(guard, canvas)), /alias/);
  assert.equal(acquired, 1);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /texture identity/);
  assert.match(errors[1], /alias/);
  assert.equal(gpu.recordedPasses.length, before);
  post.dispose();
});

test("taau: scale steps keep output history and replace only render-sized resources", () => {
  const gpu: MockGpu = makeMockGpu();
  const ctx: any = makeSandbox({});
  for (const name of ["temporal-camera","taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + name + ".ts");
  let device = gpu.device;
  const ctrl = ctx.window.__gosx_scene3d_taau_wgpu_api.createTAAUController(() => ({device}));
  let now=10;
  function run(width: number, height: number, out=128) {
    const f = {renderWidth:width, renderHeight:height, outputWidth:out, outputHeight:out,
      projection:perspective(1.2), view:identityView(), viewProjection:identityView(), samples:1,
      nowMs:now+=16, applyJitter:false, colorView:{}, depthView:{}, config:{ enableRCAS:false }};
    const result=ctrl.beginFrame(f);
    assert.equal(ctrl.resolve(device.createCommandEncoder({}),f),true);
    return result.historyValid;
  }
  assert.equal(run(64,64),false);
  const initial = gpu.createdTextures.slice();
  const first = ctrl.outputView()._texId;
  assert.equal(run(96,96),true);
  assert.notEqual(ctrl.outputView()._texId,first);
  assert.equal(gpu.createdTextures.length,initial.length+2);
  assert.deepEqual(initial.filter((t:any)=>t.destroyed).map((t:any)=>t.label).sort(),["gosx-taau-dilated-vel","gosx-taau-reactive"]);
  assert.equal(run(65,64),true);
  assert.equal(ctrl.outputView()._texId,first);
  assert.equal(ctrl.stats().resets,0);
  assert.equal(run(72,72,144),false);
  assert.equal(ctrl.stats().resets,1);
  assert.ok(initial.every((t:any)=>t.destroyed));
  const next: MockGpu = makeMockGpu();
  device=next.device;
  assert.equal(run(72,72,144),false);
  assert.ok(gpu.createdTextures.every((t:any)=>t.destroyed));
  ctrl.dispose();
  assert.ok(next.createdTextures.every((t:any)=>t.destroyed));
});

test("compute upscaling retains TAA instance tracking through the velocity-only pass", () => {
  const { ctx, device, encoder } = postFixture();
  for (const file of ["temporal-camera", "taau-wgpu"]) loadInto(ctx, "client/runtime/scene3d/" + file + ".ts");
  const calls: string[] = [];
  const velocity = device.createTexture({ size: [64, 64], format: "rgba16float", usage: 20 }).createView();
  const record = (phase: string, chain: any[]) => {
    assert.equal(chain.length, 1);
    assert.equal(chain[0].kind, "motionBlur");
    calls.push(phase + ":" + (chain[0].trackInstances === true));
  };
  ctx.wgpuPostfxModule = (_name: string, inert: any) => ({
    ...inert,
    prepare(chain: any[]) { record("prepare", chain); },
    beginFrame(chain: any[]) { record("begin", chain); },
    resolve(_encoder: any, chain: any[]) { record("resolve", chain); },
    velocityView() { return velocity; },
  });
  const taa = ctx.wgpuPostfxTemporalAA(() => ({ device }));
  const bundle = { environment: { taau: { enabled: true, renderScale: 0.5 } } };
  let now = 0;
  for (const trackInstances of [true, false, true]) {
    const effects = [{ kind: "taa", trackInstances }];
    const frame = { bundle, width: 64, height: 64, outputWidth: 128, outputHeight: 128, samples: 1,
      postProcessing: true, perspective: true, projection: perspective(1), view: identityView(),
      colorView: {}, depthView: {}, now: (now += 16) };
    calls.length = 0;
    taa.prepare(effects, true, 1, false, bundle);
    assert.ok(taa.beginFrame(effects, frame));
    assert.equal(taa.resolve(encoder, effects, frame).length, 0);
    assert.deepEqual(calls, ["prepare", "begin", "resolve"].map(key => key + ":" + trackInstances));
  }
  taa.dispose();
});
