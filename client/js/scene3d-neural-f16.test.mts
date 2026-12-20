import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCENE3D_DIR = path.join(REPO_ROOT, "client", "runtime", "scene3d");
const ts = createRequire(path.join(REPO_ROOT, "client", "runtime", "package.json"))("typescript");

function loadRuntime() {
  const window: Record<string, any> = {};
  const context: Record<string, any> = {
    window,
    self: window,
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Error,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    TextEncoder,
    JSON,
    GPUBufferUsage: { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 },
  };
  context.globalThis = context;
  const vmContext = vm.createContext(context);
  for (const name of ["neural-mll-wgpu.ts", "ml-shader-wgpu.ts", "neural-denoise-wgpu.ts"]) {
    const source = fs.readFileSync(path.join(SCENE3D_DIR, name), "utf8");
    const output = ts.transpileModule(source, {
      fileName: name,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, skipLibCheck: true },
    }).outputText;
    vm.runInContext(output, vmContext, { filename: name });
  }
  return { window, context };
}

function mockDevice(featureNames: string[] = []) {
  const shaderModules: Array<{ label: string; code: string }> = [];
  const enabled = new Set(featureNames);
  const device = {
    features: { has: (name: string) => enabled.has(name) },
    limits: { minUniformBufferOffsetAlignment: 256 },
    queue: { writeBuffer() {} },
    createBuffer(descriptor: { label: string; size: number }) {
      return { ...descriptor, destroy() {} };
    },
    createShaderModule(descriptor: { label: string; code: string }) {
      shaderModules.push(descriptor);
      return { descriptor };
    },
    createComputePipeline() {
      return { getBindGroupLayout: () => ({}) };
    },
  };
  return { device, shaderModules };
}

test("denoiser selects shader-f16 and subgroup WGSL only for enabled device features", () => {
  const { window } = loadRuntime();
  const { device, shaderModules } = mockDevice(["shader-f16", "subgroups"]);
  const denoiser = window.__gosx_scene3d_neural_denoise_api.createNeuralDenoiser(device);
  const shader = shaderModules[0]!.code;
  const stats = denoiser.getStats();

  assert.match(shader, /^enable f16;/);
  assert.match(shader, /^enable subgroups;/m);
  assert.match(shader, /var acc: f16 = f16\(0\.0\);/);
  assert.match(shader, /subgroupAdd\(0\.0\)/);
  assert.equal(stats.precisionMode, "f16");
  assert.equal(stats.shaderF16, true);
  assert.equal(stats.subgroups, true);
  denoiser.dispose();
});

test("missing device features retain the exact f32, non-subgroup shader path and telemetry", () => {
  const { window, context } = loadRuntime();
  const { device, shaderModules } = mockDevice();
  const denoiser = window.__gosx_scene3d_neural_denoise_api.createNeuralDenoiser(device);
  const shader = shaderModules[0]!.code;
  const stats = denoiser.getStats();
  const mll = context.__gosx_scene3d_neural_mll_api;

  assert.equal(shader, window.__gosx_scene3d_neural_denoise_api.WGSL_NEURAL_DENOISE_TEMPORAL);
  assert.doesNotMatch(shader, /^enable (?:f16|subgroups);/m);
  assert.doesNotMatch(shader, /\bf16\b|subgroupAdd/);
  assert.equal(stats.precisionMode, "f32");
  assert.equal(stats.shaderF16, false);
  assert.equal(stats.subgroups, false);
  assert.equal(mll.mlShaderWGSL([4, 8, 4, 2]), mll.mlShaderWGSL([4, 8, 4, 2], {}));
  denoiser.dispose();
});

test("f16 and subgroup WGSL enable directives are independently feature-gated", () => {
  const { window } = loadRuntime();
  const { device, shaderModules } = mockDevice(["subgroups"]);
  const denoiser = window.__gosx_scene3d_neural_denoise_api.createNeuralDenoiser(device);
  const shader = shaderModules[0]!.code;
  const stats = denoiser.getStats();

  assert.doesNotMatch(shader, /^enable f16;/m);
  assert.match(shader, /^enable subgroups;/m);
  assert.doesNotMatch(shader, /\bf16\b/);
  assert.match(shader, /subgroupAdd\(0\.0\)/);
  assert.equal(stats.precisionMode, "f32");
  assert.equal(stats.shaderF16, false);
  assert.equal(stats.subgroups, true);
  denoiser.dispose();
});
