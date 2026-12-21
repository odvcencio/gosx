import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

interface TAAUApi {
  WGSL_TAAU_REACTIVE_MASK_CS: string;
  WGSL_TAAU_ACCUMULATE_CS: string;
  computeReactiveMaskValue(sample: {
    transparent?: number;
    emissive?: number;
    foliage?: number;
    disocclusion?: number;
    water?: number;
    particles?: number;
    splats?: number;
    lumaInstability?: number;
    coverage?: number;
  }, weights?: { water?: number; particles?: number; splats?: number }, globalWeight?: number): {
    reactive: number;
    authored: number;
    instability: number;
    historyClamp: number;
    channels: { water: number; particles: number; splats: number; foliage: number; disocclusion: number };
  };
  computeTemporalUpscaleSettings(outputWidth: number, outputHeight: number, renderScale?: number, historyFilter?: "catmull-rom" | "lanczos2"): {
    renderWidth: number;
    renderHeight: number;
    outputWidth: number;
    outputHeight: number;
    renderScale: number;
    upscaled: boolean;
    historyFilter: "catmull-rom" | "lanczos2";
  };
  haltonJitter(frameIndex: number, phases: number, renderWidth: number, renderHeight: number): [number, number];
  computeHaltonJitterMatrix(frameIndex: number, phases: number, renderWidth: number, renderHeight: number): Float32Array;
  createTemporalVarianceGuidanceDescriptor(varianceView: unknown, reactiveView: unknown, width: number, height: number, renderScale: number, historyValid: boolean, frameIndex: number): {
    varianceView: unknown;
    reactiveView: unknown;
    width: number;
    height: number;
    renderScale: number;
    historyValid: boolean;
    frameIndex: number;
  };
}

interface NeuralDenoiseApi {
  WGSL_NEURAL_DENOISE_TEMPORAL: string;
}

function transpile(relativePath: string): string {
  const source = fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
    fileName: relativePath,
  });
  assert.equal((result.diagnostics ?? []).length, 0, `${relativePath} transpile errors`);
  return result.outputText;
}

function loadTAAU(): TAAUApi {
  const context = vm.createContext({});
  (context as unknown as { window: unknown }).window = context;
  vm.runInContext(transpile("client/runtime/scene3d/taau-wgpu.ts"), context, { filename: "taau-wgpu.ts" });
  return (context as unknown as { __gosx_scene3d_taau_wgpu_api: TAAUApi }).__gosx_scene3d_taau_wgpu_api;
}

function loadNeuralDenoiser(): NeuralDenoiseApi {
  const context = vm.createContext({ mlShaderWGSL: (): string => "" });
  vm.runInContext(transpile("client/runtime/scene3d/neural-denoise-wgpu.ts"), context, { filename: "neural-denoise-wgpu.ts" });
  return (context as unknown as { __gosx_scene3d_neural_denoise_api: NeuralDenoiseApi }).__gosx_scene3d_neural_denoise_api;
}

test("reactive channels report water, particles, splats, foliage and disocclusion clamping", () => {
  const taau = loadTAAU();
  const result = taau.computeReactiveMaskValue({
    water: 0.4,
    particles: 0.6,
    splats: 0.8,
    foliage: 0.2,
    disocclusion: 0.3,
  }, { water: 0.5, particles: 0.5, splats: 0.5 });

  assert.equal(result.channels.water, 0.2);
  assert.equal(result.channels.particles, 0.3);
  assert.equal(result.channels.splats, 0.4);
  assert.equal(result.channels.foliage, 0.17);
  assert.equal(result.channels.disocclusion, 0.3);
  assert.equal(result.historyClamp, 0.4);
  assert.equal(result.reactive, 0.4);
});

test("temporal upscale config clamps internal scale and selects a history reconstruction filter", () => {
  const taau = loadTAAU();
  const reduced = taau.computeTemporalUpscaleSettings(1920, 1080, 0.5, "lanczos2");
  assert.equal(reduced.renderWidth, 960);
  assert.equal(reduced.renderHeight, 540);
  assert.equal(reduced.outputWidth, 1920);
  assert.equal(reduced.outputHeight, 1080);
  assert.equal(reduced.renderScale, 0.5);
  assert.equal(reduced.upscaled, true);
  assert.equal(reduced.historyFilter, "lanczos2");
  assert.equal(taau.computeTemporalUpscaleSettings(1280, 720, 1).historyFilter, "catmull-rom");
  assert.equal(taau.computeTemporalUpscaleSettings(1280, 720, 0.2).renderScale, 0.5);
});

test("Halton jitter matrix is deterministic and carries the NDC jitter translation", () => {
  const taau = loadTAAU();
  const first = Array.from(taau.computeHaltonJitterMatrix(7, 16, 640, 360));
  const repeated = Array.from(taau.computeHaltonJitterMatrix(7, 16, 640, 360));
  const jitter = taau.haltonJitter(7, 16, 640, 360);

  assert.deepEqual(first, repeated);
  assert.equal(first[0], 1);
  assert.equal(first[5], 1);
  assert.equal(first[10], 1);
  assert.equal(first[15], 1);
  assert.ok(Math.abs(first[12]! - jitter[0]) < 1e-9);
  assert.ok(Math.abs(first[13]! - jitter[1]) < 1e-9);
});

test("TAAU temporal variance descriptor is consumable by the neural denoiser", () => {
  const taau = loadTAAU();
  const neural = loadNeuralDenoiser();
  const varianceView = { name: "temporal-luma-confidence" };
  const reactiveView = { name: "reactive-mask" };
  const guidance = taau.createTemporalVarianceGuidanceDescriptor(varianceView, reactiveView, 1920, 1080, 0.75, true, 12);

  assert.equal(guidance.varianceView, varianceView);
  assert.equal(guidance.reactiveView, reactiveView);
  assert.equal(guidance.width, 1920);
  assert.equal(guidance.height, 1080);
  assert.equal(guidance.renderScale, 0.75);
  assert.equal(guidance.historyValid, true);
  assert.equal(guidance.frameIndex, 12);
  assert.match(neural.WGSL_NEURAL_DENOISE_TEMPORAL, /binding\(10\).*temporalVarianceTex/);
  assert.match(neural.WGSL_NEURAL_DENOISE_TEMPORAL, /binding\(11\).*temporalReactiveTex/);
  assert.match(neural.WGSL_NEURAL_DENOISE_TEMPORAL, /temporalReactive/);
});

test("TAAU shader exposes specialized reactive masks and configurable Lanczos temporal history", () => {
  const taau = loadTAAU();
  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /waterTex/);
  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /particlesTex/);
  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /splatsTex/);
  assert.match(taau.WGSL_TAAU_ACCUMULATE_CS, /sHistLanczos2/);
  assert.match(taau.WGSL_TAAU_ACCUMULATE_CS, /sHistCR/);
});
