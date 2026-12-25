import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const ts = require(path.join(ROOT, "client/runtime/node_modules/typescript"));

function atmosphereContext(): any {
  const source = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/webgpu-atmosphere.ts"), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const context: any = {
    console,
    Math,
    Float32Array,
    ArrayBuffer,
    Number,
    Boolean,
    Object,
    Array,
    Map,
    GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64 },
    GPUShaderStage: { FRAGMENT: 2 },
    WGSL_ENCODE_SRGB: "fn gosxEncodeSRGB(c: vec3f) -> vec3f { return c; }",
    sceneSkyPhysicalSource: () => "",
    sceneSkyClouds: (raw: any) => raw && typeof raw === "object"
      ? { coverage: 0.45, altitude: 1500, scale: 3000, speed: 8, direction: 0, opacity: 0.85, ...raw }
      : null,
    sceneAtmosphereQuality: () => ({ clouds: true, cloudOctaves: 4 }),
    sceneCloudUniformData: (_opts: any, out: Float32Array) => { out.fill(0); },
    wgpuCreateValidatedPipeline: (device: any, _kind: string, desc: any) => device.createRenderPipeline(desc),
    wgpuRequirePipeline: (pipeline: any) => pipeline,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(code, context);
  context.SCENE_CLOUD_SHADER_WGSL = vm.runInContext("SCENE_CLOUD_SHADER_WGSL", context);
  context.SCENE_CLOUD_WGSL = vm.runInContext("SCENE_CLOUD_WGSL", context);
  return context;
}

function mockDevice(): any {
  const calls: any = { modules: [], writes: [], pipelines: [] };
  let id = 1;
  const device: any = checkGPUBindings({
    calls,
    queue: { writeBuffer(_buffer: any, _offset: number, values: Float32Array) { calls.writes.push(Array.from(values)); } },
    createBuffer(desc: any) { return { id: id++, desc, destroy() {} }; },
    createBindGroupLayout(desc: any) { return { id: id++, desc }; },
    createPipelineLayout(desc: any) { return { id: id++, desc }; },
    createShaderModule(desc: any) { const module = { id: id++, ...desc }; calls.modules.push(module); return module; },
    createBindGroup(desc: any) { return { id: id++, desc }; },
    createRenderPipeline(desc: any) { const pipeline = { id: id++, desc }; calls.pipelines.push(pipeline); return pipeline; },
  });
  return device;
}

const cloudEnv = (speed = 0) => ({
  sky: {
    mode: "physical",
    sunDirection: { x: 0.6, y: 0.8, z: 0 },
    clouds: { coverage: 0.5, altitude: 1000, scale: 1000, speed, direction: 90, opacity: 1 },
  },
});

test("cloud WGSL draws the shared layer and no other, with Bayer jitter and opt-in history blending", () => {
  const ctx = atmosphereContext();
  const shader = String(ctx.SCENE_CLOUD_SHADER_WGSL).replace("//SKY", "").replace("//CLOUD", ctx.SCENE_CLOUD_WGSL);
  assert.deepEqual(shader.match(/\bfn gosx\w*Cloud\w*/g), ["fn gosxCloudSurface", "fn gosxClouds"]);
  assert.match(shader, /let hg=0\.42\//, "WebGL2 draws a rim near the sun, so WebGPU does too");
  assert.match(shader, /historyWeight=clamp\(cloud\.p\[6\]\.w/);
  assert.match(shader, /select\(0\.0,1\.0,historyWeight>0\.0\)/);

  const schedule = ctx.sceneCloudSubsampleSchedule(0, { divisor: 4 });
  assert.equal(schedule.jitterX, -0.46875);
  assert.equal(schedule.jitterY, -0.46875);
  const phases = new Set<number>();
  for (let i = 0; i < 16; i++) {
    const jitter = ctx.sceneCloudSubsampleSchedule(i, { divisor: 4 });
    assert.ok(jitter.jitterX >= -0.5 && jitter.jitterX < 0.5);
    assert.ok(jitter.jitterY >= -0.5 && jitter.jitterY < 0.5);
    phases.add(jitter.jitterX);
  }
  assert.equal(phases.size, 16, "4x4 Bayer pattern visits each subpixel row once");
});

test("cloud WebGPU draw packs jitter and temporal history weight without changing first-frame output", () => {
  const ctx = atmosphereContext();
  const device = mockDevice();
  const clouds = ctx.createSceneCloudWebGPU(device);
  const pass: any = { setPipeline() {}, setBindGroup() {}, draw() {} };
  const env = cloudEnv();
  clouds.draw(pass, { environment: env, meta: {}, camera: { x: 0, y: 2, z: 0 }, format: "rgba16float", samples: 1, timeSeconds: 1 });
  const first = device.calls.writes.at(-1) as number[];
  assert.equal(first[27], 0, "history disabled on reset frame");
  assert.ok(Number.isFinite(first[25]) && Number.isFinite(first[26]));
  assert.equal(clouds.temporalState().historyWeight, 0);

  clouds.draw(pass, { environment: env, meta: {}, camera: { x: 0.2, y: 2, z: 0 }, format: "rgba16float", samples: 1, timeSeconds: 1.1 });
  const next = device.calls.writes.at(-1) as number[];
  assert.equal(next[27], clouds.temporalState().historyWeight);
  assert.ok(next[27] > 0 && next[27] <= 0.9);
  assert.ok(next[25] !== first[25] || next[26] !== first[26], "jitter advances on subsequent frame");
  clouds.dispose();
});

test("gosxCloudShadowTransmittance deterministically projects moving cloud shadow on world XZ", () => {
  const ctx = atmosphereContext();
  const env = cloudEnv(120);
  const atStart = ctx.sceneCloudShadowMetadata({ environment: env, timeSeconds: 0 });
  const later = ctx.sceneCloudShadowMetadata({ environment: env, timeSeconds: 10 });
  const sample = [240, -180] as [number, number];
  const first = ctx.gosxCloudShadowTransmittance(sample, atStart);
  assert.equal(ctx.gosxCloudShadowTransmittance(sample, atStart), first, "same position and metadata are deterministic");
  assert.ok(first >= 0 && first <= 1);
  assert.equal(ctx.gosxCloudShadowTransmittance(sample, null), 1, "missing shadow data leaves lighting unchanged");
  assert.equal(ctx.gosxCloudShadowTransmittance(sample, { ...atStart, enabled: false }), 1);

  let moved = false;
  for (let x = -1500; x <= 1500; x += 125) {
    for (let z = -1500; z <= 1500; z += 125) {
      const p: [number, number] = [x, z];
      if (Math.abs(ctx.gosxCloudShadowTransmittance(p, atStart) - ctx.gosxCloudShadowTransmittance(p, later)) > 1e-4) moved = true;
    }
  }
  assert.equal(moved, true, "wind drift moves the shadow projection over the ground");

  const device = mockDevice();
  const clouds = ctx.createSceneCloudWebGPU(device);
  const pass: any = { setPipeline() {}, setBindGroup() {}, draw() {} };
  clouds.draw(pass, { environment: env, meta: {}, camera: { x: 0, y: 2, z: 0 }, format: "rgba16float", samples: 1, timeSeconds: 10 });
  assert.equal(clouds.shadowTransmittance(sample), ctx.gosxCloudShadowTransmittance(sample, clouds.shadowMetadata()));
  clouds.dispose();
});
