import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const ts = require(path.join(ROOT, "client/runtime/node_modules/typescript"));

function transpile(relPath: string): string {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function findNaga(): string | null {
  try {
    execFileSync("naga", ["--version"], { stdio: "ignore" });
    return "naga";
  } catch {
    return null;
  }
}

function validateWGSL(label: string, code: string): void {
  const naga = findNaga();
  if (!naga) return;
  const tmpFile = path.join(os.tmpdir(), `gosx-naga-${label}-${process.pid}-${Math.random().toString(36).slice(2)}.wgsl`);
  fs.writeFileSync(tmpFile, code, "utf8");
  try {
    execFileSync(naga, [tmpFile], { stdio: "pipe" });
  } catch (err: any) {
    const detail = err?.stderr ? String(err.stderr) : String(err);
    assert.fail(`naga rejected WGSL "${label}":\n${detail}`);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

function createMockDevice() {
  let nextId = 1;
  const calls = {
    shaderModules: [] as Array<{ id: number; label: string; code: string }>,
    bindGroupLayouts: [] as Array<{ id: number; desc: any }>,
    bindGroups: [] as Array<{ id: number; desc: any }>,
    pipelines: [] as Array<{ id: number; kind: string; desc: any }>,
    textures: [] as Array<{ id: number; desc: any }>,
    buffers: [] as Array<{ id: number; desc: any }>,
    writes: [] as Array<{ buf: any; offset: number; floats: number[] }>,
    computePasses: [] as Array<{ label: string; pipeline: any; bindGroup: any; dispatches: number[][]; ended: boolean }>,
    renderPasses: [] as Array<{ label: string; ended: boolean }>,
    destroyed: [] as any[],
  };
  const device: any = checkGPUBindings({
    limits: { maxTextureDimension2D: 4096, maxTextureDimension3D: 256 },
    queue: {
      writeBuffer(buf: any, offset: number, data: ArrayBufferView) {
        const view = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
        calls.writes.push({ buf, offset, floats: Array.from(view) });
      },
      submit() {},
    },
    createShaderModule(desc: any) {
      const m = { id: nextId++, label: desc?.label || "", code: desc?.code || "" };
      calls.shaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc: any) {
      const l = { id: nextId++, desc };
      calls.bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc: any) {
      return { id: nextId++, desc };
    },
    createBindGroup(desc: any) {
      const bg = { id: nextId++, desc };
      calls.bindGroups.push(bg);
      return bg;
    },
    createSampler(desc: any) {
      return { id: nextId++, desc };
    },
    createBuffer(desc: any) {
      const b = { id: nextId++, desc, destroy() { calls.destroyed.push(b); } };
      calls.buffers.push(b);
      return b;
    },
    createTexture(desc: any) {
      const t = {
        id: nextId++,
        desc,
        createView(vd?: any) { return { id: nextId++, textureId: t.id, viewDesc: vd }; },
        destroy() { calls.destroyed.push(t); },
      };
      calls.textures.push(t);
      return t;
    },
    createComputePipeline(desc: any) {
      const p = { id: nextId++, kind: "compute", desc };
      calls.pipelines.push(p);
      return p;
    },
    createRenderPipeline(desc: any) {
      const p = { id: nextId++, kind: "render", desc };
      calls.pipelines.push(p);
      return p;
    },
    createCommandEncoder() {
      return {
        beginComputePass(desc: any) {
          const rec = { label: desc?.label || "", pipeline: null as any, bindGroup: null as any, dispatches: [] as number[][], ended: false };
          calls.computePasses.push(rec);
          return {
            setPipeline(p: any) { rec.pipeline = p; },
            setBindGroup(_i: number, bg: any) { rec.bindGroup = bg; },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y, z]); },
            end() { rec.ended = true; },
          };
        },
        beginRenderPass(desc: any) {
          const rec = { label: desc?.label || "", ended: false };
          calls.renderPasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            draw() {},
            end() { rec.ended = true; },
          };
        },
      };
    },
  });
  return { device, calls };
}

function loadVolumetricsContext() {
  const ctx: any = {
    window: {},
    console,
    Math,
    Float32Array,
    Uint32Array,
    Number,
    Boolean,
    Object,
    Array,
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(transpile("client/runtime/scene3d/volumetrics-wgpu.ts"), ctx);
  return ctx.window.__gosx_scene3d_volumetrics_wgpu_api;
}

function loadAtmosphereContext() {
  const ctx: any = {
    console,
    Math,
    Float32Array,
    ArrayBuffer,
    Number,
    Boolean,
    Object,
    Array,
    Map,
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    WGSL_ENCODE_SRGB: "fn gosxEncodeSRGB(c: vec3f) -> vec3f { return c; }",
    sceneSkyPhysicalSource: () => "",
    sceneAgXSource: () => "",
    sceneSkyClouds: (raw: any) =>
      raw && typeof raw === "object"
        ? { coverage: 0.45, altitude: 1500, scale: 3000, speed: 8, direction: 0, opacity: 0.85, ...raw }
        : null,
    sceneAtmosphereQuality: (meta: any) => ({ clouds: !(meta && meta.cloudsOff), raySamples: 32, haze: true }),
    sceneAtmospherePostKey: () => "haze",
    sceneAtmospherePostUniforms: (_e: any, _c: any, _w: any, out: Float32Array) => { out.fill(0); },
    sceneCloudUniformData: (_opts: any, out: Float32Array) => { out.fill(0); },
    wgpuCreateValidatedPipeline: (device: any, kind: string, desc: any) =>
      kind === "compute" ? device.createComputePipeline(desc) : device.createRenderPipeline(desc),
    wgpuRequirePipeline: (p: any) => p,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-atmosphere.ts"), ctx);
  return ctx;
}

test("1. Volumetrics WGSL shaders validate cleanly under naga", () => {
  const api = loadVolumetricsContext();
  validateWGSL("vol-inject", api.WGSL_FROXEL_INJECT_COMPUTE);
  validateWGSL("vol-temporal", api.WGSL_FROXEL_TEMPORAL_COMPUTE);
  validateWGSL("vol-raymarch-serial", api.WGSL_FROXEL_RAYMARCH_COMPUTE);
  validateWGSL("vol-raymarch-parallel", api.WGSL_FROXEL_RAYMARCH_PARALLEL_COMPUTE);
  validateWGSL("vol-denoise-xy", api.WGSL_FROXEL_DENOISE_XY_COMPUTE);
  validateWGSL("vol-composite", api.WGSL_FROXEL_FULLSCREEN_VERTEX + "\n" + api.WGSL_FROXEL_COMPOSITE_FRAGMENT);
});

test("2. Volumetrics parallel prefix/block integration is option-gated and preserves serial default", () => {
  const api = loadVolumetricsContext();
  const { device, calls } = createMockDevice();

  // Default serial path: 4 compute passes (incl. cloud-shadow), 4 3D textures, raymarch [8,5,1].
  const serial = api.createVolumetrics(device, { config: { gridWidth: 64, gridHeight: 36, gridDepth: 32 } });
  serial.update(device.createCommandEncoder(), { cameraPos: [0, 2, 10] });
  assert.equal(calls.computePasses.length, 4);
  assert.deepEqual(Array.from(calls.computePasses[3].dispatches[0]), [8, 5, 1]);
  assert.equal(calls.computePasses[3].pipeline.desc.compute.entryPoint, "raymarchMain");
  assert.equal(calls.textures.filter((t) => t.desc.dimension === "3d").length, 4);
  serial.dispose();
  assert.equal(calls.destroyed.length, 10);

  // Parallel prefix/block scan path: same 4 passes & 4 3D textures, raymarchParallelMain [64,36,1].
  const par = createMockDevice();
  const parallel = api.createVolumetrics(par.device, {
    config: { gridWidth: 64, gridHeight: 36, gridDepth: 128, parallelIntegration: true },
  });
  parallel.update(par.device.createCommandEncoder(), { cameraPos: [0, 2, 10] });
  assert.equal(par.calls.computePasses.length, 4);
  assert.equal(par.calls.computePasses[3].pipeline.desc.compute.entryPoint, "raymarchParallelMain");
  assert.deepEqual(Array.from(par.calls.computePasses[3].dispatches[0]), [64, 36, 1]);
  assert.equal(par.calls.textures.filter((t) => t.desc.dimension === "3d").length, 4);
  parallel.dispose();
  assert.equal(par.calls.destroyed.length, 10);

  // Block plan helper normalizes block sizes and counts multi-block depths.
  const plan128 = api.volParallelIntegrationPlan([64, 36, 128], 64);
  assert.equal(plan128.blockSize, 64);
  assert.equal(plan128.blockCount, 2);
  assert.deepEqual(Array.from(plan128.workgroups), [64, 36, 1]);

  const planClamp = api.volParallelIntegrationPlan([32, 16, 100], 50);
  assert.equal(planClamp.blockSize, 32, "non-power-of-two rounds down to valid power of two");
  assert.equal(planClamp.blockCount, 4);

  // Verify associative block prefix scan equivalence against serial raymarch across 160 slices.
  const slices = Array.from({ length: 160 }, (_, z) => {
    const sigma = 0.015 + 0.01 * Math.sin(z * 0.23);
    const dz = 0.5 + z * 0.02;
    const st = Math.exp(-sigma * dz);
    const wt = (1 - st) / sigma;
    const sr = 0.4 + 0.3 * Math.cos(z * 0.17);
    return { l: sr * wt, t: st };
  });
  // Serial
  const serialOut: Array<{ l: number; t: number }> = [];
  let accL = 0, accT = 1;
  for (const s of slices) {
    accL += accT * s.l;
    accT *= s.t;
    serialOut.push({ l: accL, t: accT });
  }
  // Parallel Hillis-Steele in blocks of 64 with carry
  const blockSize = 64;
  const parOut: Array<{ l: number; t: number }> = new Array(slices.length);
  let carryL = 0, carryT = 1;
  for (let b = 0; b < Math.ceil(slices.length / blockSize); b++) {
    const sL = new Array<number>(blockSize).fill(0);
    const sT = new Array<number>(blockSize).fill(1);
    for (let lid = 0; lid < blockSize; lid++) {
      const z = b * blockSize + lid;
      if (z < slices.length) { sL[lid] = slices[z].l; sT[lid] = slices[z].t; }
    }
    for (let stride = 1; stride < blockSize; stride <<= 1) {
      const nL = sL.slice(), nT = sT.slice();
      for (let lid = stride; lid < blockSize; lid++) {
        nL[lid] = sL[lid - stride] + sT[lid - stride] * sL[lid];
        nT[lid] = sT[lid - stride] * sT[lid];
      }
      for (let lid = 0; lid < blockSize; lid++) { sL[lid] = nL[lid]; sT[lid] = nT[lid]; }
    }
    for (let lid = 0; lid < blockSize; lid++) {
      const z = b * blockSize + lid;
      if (z < slices.length) parOut[z] = { l: carryL + carryT * sL[lid], t: carryT * sT[lid] };
    }
    const nextCarryL = carryL + carryT * sL[blockSize - 1];
    const nextCarryT = carryT * sT[blockSize - 1];
    carryL = nextCarryL;
    carryT = nextCarryT;
  }
  for (let z = 0; z < slices.length; z++) {
    assert.ok(Math.abs(parOut[z].l - serialOut[z].l) < 1e-10, `slice ${z} scatter mismatch`);
    assert.ok(Math.abs(parOut[z].t - serialOut[z].t) < 1e-10, `slice ${z} transmittance mismatch`);
  }
});

test("3. Volumetrics depth-aware XY denoising config clamps inputs and gates compute pass", () => {
  const api = loadVolumetricsContext();
  assert.equal(api.volNormalizeDenoiseConfig({}).enabled, false);
  assert.equal(api.volNormalizeDenoiseConfig({ denoise: true }).enabled, true);
  const clamped = api.volNormalizeDenoiseConfig({
    denoise: { depthSigma: Number.NaN, spatialSigma: 100, radius: 99, strength: -5 },
  });
  assert.equal(clamped.enabled, true);
  assert.equal(clamped.depthSigma, 0.12);
  assert.equal(clamped.spatialSigma, 8);
  assert.equal(clamped.radius, 3);
  assert.equal(clamped.strength, 0);

  const packed = new Float32Array(8);
  api.volPackDenoiseParams(packed, clamped, true);
  assert.equal(packed[4], 1);
  api.volPackDenoiseParams(packed, clamped, false);
  assert.equal(packed[4], 0);

  // Enabled denoise inserts pass between temporal & raymarch, lazily allocates resources, and cleans up on dispose.
  const { device, calls } = createMockDevice();
  const vol = api.createVolumetrics(device, {
    config: { gridWidth: 32, gridHeight: 16, gridDepth: 16, denoise: { enabled: true, radius: 2, strength: 0.8 }, parallelIntegration: true },
  });
  const depthView = { id: "scene-depth" };
  vol.update(device.createCommandEncoder(), { cameraPos: [0, 2, 10], depthView });
  assert.deepEqual(calls.computePasses.map((p) => p.label), [
    "gosx-volumetrics-cloud-shadow",
    "gosx-volumetrics-inject",
    "gosx-volumetrics-temporal",
    "gosx-volumetrics-denoise",
    "gosx-volumetrics-raymarch",
  ]);
  const denoiseWrite = calls.writes.find((w) => w.floats.length === 8);
  assert.ok(denoiseWrite, "denoise params buffer written");
  assert.equal(denoiseWrite!.floats[2], 2);
  assert.equal(denoiseWrite!.floats[4], 1, "depthView present enables depth-aware flag");
  // Verify depthView bound at binding 3 in denoise pass
  const denoiseBG = calls.computePasses[3].bindGroup;
  const depthBinding = denoiseBG.desc.entries.find((e: any) => e.binding === 3);
  assert.equal(depthBinding.resource, depthView);
  // Second frame without depthView disables depth-aware flag
  vol.update(device.createCommandEncoder(), { cameraPos: [0, 2, 10] });
  const latestDenoiseWrite = calls.writes.filter((w) => w.floats.length === 8).at(-1)!;
  assert.equal(latestDenoiseWrite.floats[4], 0);

  const allocCount = calls.textures.length + calls.buffers.length;
  vol.dispose();
  assert.equal(calls.destroyed.length, allocCount, "all textures (incl. denoise & fallback depth) and buffers destroyed");
});

test("4. Cloud temporal WGSL validates under naga", () => {
  const ctx = loadAtmosphereContext();
  const wgsl = vm.runInContext("SCENE_CLOUD_TEMPORAL_WGSL", ctx);
  validateWGSL("cloud-temporal", wgsl);
});

test("5. Cloud jittered sub-sample scheduler targets 2-4x fewer rays/frame", () => {
  const ctx = loadAtmosphereContext();
  for (const divisor of [2, 3, 4]) {
    const seen = new Set<string>();
    for (let f = 0; f < divisor; f++) {
      const s = ctx.sceneCloudSubsampleSchedule(f, { divisor });
      assert.equal(s.divisor, divisor);
      assert.ok(s.rayBudgetRatio >= 0.25 && s.rayBudgetRatio <= 0.5, `ratio ${s.rayBudgetRatio} in [0.25, 0.5]`);
      assert.ok(s.jitterX >= -0.5 && s.jitterX <= 0.5);
      assert.ok(s.jitterY >= -0.5 && s.jitterY <= 0.5);
      assert.ok(s.offsetX >= 0 && s.offsetX < s.tileWidth);
      assert.ok(s.offsetY >= 0 && s.offsetY < s.tileHeight);
      seen.add(`${s.offsetX},${s.offsetY}`);
    }
    assert.equal(seen.size, divisor, `divisor ${divisor} covers all ${divisor} tile offsets`);
  }
});

test("6. Cloud temporal history accumulation, reprojection drift, and teleport reset", () => {
  const ctx = loadAtmosphereContext();
  const state = ctx.createSceneCloudTemporalState({ subsampleDivisor: 4, teleportThreshold: 25, maxTimeDelta: 2.0 });
  const env = { sky: { mode: "physical", sunDirection: { x: 0.4, y: 0.8, z: -0.4 }, clouds: { coverage: 0.5, altitude: 1500, scale: 2000, speed: 20, direction: 90, opacity: 0.8 } } };
  const viewFwd = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  // Frame 0: init reset
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 0, y: 2, z: 0 }, view: viewFwd, timeSeconds: 10.0 });
  assert.equal(state.resetReason, "init");
  assert.equal(state.historyFrames, 0);
  assert.equal(state.blendFactor, 1.0);
  assert.equal(state.historyWeight, 0.0);

  // Frame 1..3: continuous motion accumulates history and computes wind drift UV offset
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 0.5, y: 2, z: 0 }, view: viewFwd, timeSeconds: 10.1 });
  assert.equal(state.resetReason, "");
  assert.equal(state.historyFrames, 1);
  assert.ok(Math.abs(state.historyWeight - 0.5) < 1e-6);
  // direction=90 => wind along +X: 20 m/s * 0.1 s / 2000 m = 0.001
  assert.ok(Math.abs(state.reprojectionOffsetUV[0] - 0.001) < 1e-6);
  assert.ok(Math.abs(state.reprojectionOffsetUV[1]) < 1e-6);

  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 1.0, y: 2, z: 0 }, view: viewFwd, timeSeconds: 10.2 });
  assert.equal(state.historyFrames, 2);
  assert.ok(state.historyWeight > 0.5 && state.blendFactor < 0.5);

  // Teleport resets history immediately
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 200, y: 2, z: 0 }, view: viewFwd, timeSeconds: 10.3 });
  assert.equal(state.resetReason, "teleport");
  assert.equal(state.historyFrames, 0);
  assert.equal(state.blendFactor, 1.0);

  // Re-accumulate once, then test large rotation snap
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 200, y: 2, z: 0 }, view: viewFwd, timeSeconds: 10.4 });
  assert.equal(state.historyFrames, 1);
  const viewTurned = new Float32Array([0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1]);
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 200, y: 2, z: 0 }, view: viewTurned, timeSeconds: 10.5 });
  assert.equal(state.resetReason, "rotation");
  assert.equal(state.historyFrames, 0);

  // Re-accumulate, then test time jump
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 200, y: 2, z: 0 }, view: viewTurned, timeSeconds: 10.6 });
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 200, y: 2, z: 0 }, view: viewTurned, timeSeconds: 20.0 });
  assert.equal(state.resetReason, "time-jump");
  assert.equal(state.historyFrames, 0);

  // Re-accumulate, then test manual reset and config jump
  ctx.sceneCloudTemporalUpdate(state, { environment: env, camera: { x: 200, y: 2, z: 0 }, view: viewTurned, timeSeconds: 20.1 });
  const envJump = { sky: { ...env.sky, clouds: { ...env.sky.clouds, coverage: 0.95 } } };
  ctx.sceneCloudTemporalUpdate(state, { environment: envJump, camera: { x: 200, y: 2, z: 0 }, view: viewTurned, timeSeconds: 20.2 });
  assert.equal(state.resetReason, "config");
  assert.equal(state.historyFrames, 0);

  ctx.sceneCloudTemporalUpdate(state, { environment: envJump, camera: { x: 200, y: 2, z: 0 }, view: viewTurned, timeSeconds: 20.3 });
  assert.equal(state.historyFrames, 1);
  ctx.sceneCloudTemporalReset(state, "manual");
  assert.equal(state.resetReason, "manual");
  assert.equal(state.valid, false);
  assert.equal(state.historyFrames, 0);
  assert.equal(state.blendFactor, 1.0);

  // NaN camera triggers teleport reset safely
  ctx.sceneCloudTemporalUpdate(state, { environment: envJump, camera: { x: 0, y: 0, z: 0 }, view: viewTurned, timeSeconds: 20.4 });
  ctx.sceneCloudTemporalUpdate(state, { environment: envJump, camera: { x: Number.NaN, y: 0, z: 0 }, view: viewTurned, timeSeconds: 20.5 });
  assert.equal(state.resetReason, "teleport");
  assert.equal(state.historyFrames, 0);
});

test("7. Cloud-shadow projection metadata couples clouds to fog/lighting & wires through sceneCloudWebGPUDraw", () => {
  const ctx = loadAtmosphereContext();
  const env = {
    sky: {
      mode: "physical",
      sunDirection: { x: 0.6, y: 0.8, z: 0 },
      clouds: { coverage: 0.5, altitude: 1000, scale: 2000, speed: 0, direction: 0, opacity: 1.0 },
    },
  };
  const meta = ctx.sceneCloudShadowMetadata({ environment: env, timeSeconds: 0 });
  assert.equal(meta.enabled, true);
  assert.equal(meta.shadowStrength, 0.5);
  assert.ok(Math.abs(meta.fogAttenuation - (1 - 0.5 * 0.65)) < 1e-6);
  // Point at origin projects along (0.6, 0.8, 0) to y=1000 => x=750, u=750/2000=0.375, v=0.
  const m = meta.projMatrix;
  assert.equal(m.length, 16);
  assert.ok(Array.from(m).every(Number.isFinite));
  assert.ok(Math.abs(m[12] - 0.375) < 1e-6, `expected u offset 0.375, got ${m[12]}`);
  assert.ok(Math.abs(m[13] - 0.0) < 1e-6);
  // Point on cloud plane (1000, 1000, 500) projects straight to (0.5, 0.25).
  const uPlane = m[0] * 1000 + m[4] * 1000 + m[8] * 500 + m[12];
  const vPlane = m[1] * 1000 + m[5] * 1000 + m[9] * 500 + m[13];
  assert.ok(Math.abs(uPlane - 0.5) < 1e-6);
  assert.ok(Math.abs(vPlane - 0.25) < 1e-6);

  // Sun below horizon fades shadow strength to 0 and fogAttenuation to 1.
  const night = ctx.sceneCloudShadowMetadata({
    environment: { sky: { ...env.sky, sunDirection: { x: 0, y: -0.5, z: -0.866 } } },
    timeSeconds: 0,
  });
  assert.equal(night.shadowStrength, 0);
  assert.equal(night.fogAttenuation, 1);

  // Integration through sceneCloudWebGPUDraw
  const { device } = createMockDevice();
  const pass = device.createCommandEncoder().beginRenderPass({});
  const resources: any = {};
  ctx.sceneCloudWebGPUDraw(resources, device, pass, {
    environment: env,
    meta: {},
    camera: { x: 0, y: 2, z: 0 },
    format: "rgba16float",
    samples: 1,
    timeSeconds: 1.0,
  });
  assert.ok(resources.cloudShadowMetadata?.enabled);
  assert.equal(resources.cloudTemporalState.historyFrames, 0);
  ctx.sceneCloudWebGPUDraw(resources, device, pass, {
    environment: env,
    meta: {},
    camera: { x: 0.2, y: 2, z: 0 },
    format: "rgba16float",
    samples: 1,
    timeSeconds: 1.1,
  });
  assert.equal(resources.cloudTemporalState.historyFrames, 1);
  // Disabling clouds disposes controller and clears metadata
  ctx.sceneCloudWebGPUDraw(resources, device, pass, { environment: env, meta: { cloudsOff: true } });
  assert.equal(resources.clouds, null);
  assert.equal(resources.cloudShadowMetadata, null);
  assert.equal(resources.cloudTemporalState, null);
});
