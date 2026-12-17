import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCENE3D_DIR = path.join(REPO_ROOT, "client", "runtime", "scene3d");
const MODELS_DIR = path.join(REPO_ROOT, "examples", "gosx-docs", "public", "models", "scene3d-ml");
const ts = createRequire(path.join(REPO_ROOT, "client", "runtime", "package.json"))("typescript");

function findNaga(): string | null {
  const cand = [process.env.NAGA_BIN, path.join(os.homedir(), ".cargo", "bin", "naga"), "naga"].filter(Boolean) as string[];
  for (const bin of cand) {
    try {
      execFileSync(bin, ["--version"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      return bin;
    } catch (_) {}
  }
  return null;
}

function makeMockDevice() {
  const dispatches: Array<{ label: string; x: number; y: number; z: number }> = [];
  const destroyed: string[] = [];
  const shaders: Array<{ label: string; code: string }> = [];
  const noop = () => {};
  const device = {
    queue: { writeBuffer: noop, writeTexture: noop, submit: noop },
    createBuffer(desc: any) {
      return { size: desc.size || 256, usage: desc.usage || 0, destroy: () => destroyed.push(desc.label || "buf") };
    },
    createTexture(desc: any) {
      return {
        width: desc.size?.width || 64,
        height: desc.size?.height || 64,
        createView: () => ({ __view: desc.label || "texview" }),
        destroy: () => destroyed.push(desc.label || "tex"),
      };
    },
    createShaderModule(desc: any) {
      shaders.push({ label: desc.label || "unnamed", code: desc.code || "" });
      return { __shader: desc.label };
    },
    createSampler() {
      return { __sampler: true };
    },
    createComputePipeline(desc: any) {
      return { getBindGroupLayout: () => ({ __bgl: desc.label }) };
    },
    createRenderPipeline(desc: any) {
      return { getBindGroupLayout: () => ({ __bgl: desc.label }) };
    },
    createBindGroup() {
      return { __bg: true };
    },
    createCommandEncoder() {
      return {
        beginComputePass(desc: any) {
          const label = desc?.label || "pass";
          return {
            setPipeline: noop,
            setBindGroup: noop,
            dispatchWorkgroups: (x: number, y = 1, z = 1) => dispatches.push({ label, x, y, z }),
            end: noop,
          };
        },
        copyTextureToTexture: noop,
      };
    },
  };
  return { device, dispatches, destroyed, shaders };
}

function loadRuntimeModules(files: string[]) {
  const win: Record<string, any> = {};
  const ctx: Record<string, any> = {
    window: win,
    self: win,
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
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, COPY_DST: 8 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  };
  ctx.globalThis = ctx;
  const vmCtx = vm.createContext(ctx);
  for (const rel of files) {
    const src = fs.readFileSync(path.join(SCENE3D_DIR, rel), "utf8");
    const out = ts.transpileModule(src, {
      fileName: rel,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, skipLibCheck: true },
    }).outputText;
    vm.runInContext(out, vmCtx, { filename: rel });
  }
  return { win, vmCtx };
}

const RUNTIME = loadRuntimeModules([
  "neural-mll-wgpu.ts",
  "neural-denoise-wgpu.ts",
  "neural-radiance-cache-wgpu.ts",
  "splat-relight-wgsl.ts",
  "neural-brdf-wgpu.ts",
  "neural-ibl-wgpu.ts",
]);

test("naga validates all Scene3D ML WGSL shaders and storage buffer limits <= 8", (t: { skip: (message?: string) => void }) => {
  const wgslShaders: Array<[string, string]> = [
    ["neural-denoise-temporal", RUNTIME.win.__gosx_scene3d_neural_denoise_api.WGSL_NEURAL_DENOISE_TEMPORAL],
    ["neural-upscale-2x", RUNTIME.win.__gosx_scene3d_neural_denoise_api.WGSL_NEURAL_UPSCALE_2X],
    ["nrc-query", RUNTIME.win.__gosx_scene3d_nrc_api.WGSL_NRC_QUERY],
    ["nrc-train", RUNTIME.win.__gosx_scene3d_nrc_api.WGSL_NRC_TRAIN],
    ["nrc-apply", RUNTIME.win.__gosx_scene3d_nrc_api.WGSL_NRC_APPLY],
    ["splat-relight", RUNTIME.win.__gosx_scene3d_splat_relight_api.WGSL_SPLAT_RELIGHT_COMPUTE],
    ["neural-brdf-bake", RUNTIME.win.__gosx_scene3d_neural_brdf_api.WGSL_NEURAL_BRDF_BAKE],
    ["neural-ibl-radiance", RUNTIME.win.__gosx_scene3d_neural_ibl_api.WGSL_NEURAL_IBL_RADIANCE],
    ["neural-ibl-irradiance", RUNTIME.win.__gosx_scene3d_neural_ibl_api.WGSL_NEURAL_IBL_IRRADIANCE],
  ];

  for (const [name, code] of wgslShaders) {
    const storageMatches = code.match(/var<\s*storage\b/g) || [];
    assert.ok(storageMatches.length <= 8, `${name} uses ${storageMatches.length} storage buffers (max 8)`);
  }

  const naga = findNaga();
  if (!naga) {
    if (process.env.GOSX_REQUIRE_NAGA === "1") {
      assert.fail("GOSX_REQUIRE_NAGA=1 set but naga binary was not found");
    }
    t.skip("naga CLI not installed");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-ml-naga-"));
  try {
    for (const [name, code] of wgslShaders) {
      const file = path.join(tmpDir, `${name}.wgsl`);
      fs.writeFileSync(file, code, "utf8");
      execFileSync(naga, [file], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseShaderMLL decodes all 5 RTX 5070 Ti trained Q8 .mll files cleanly", () => {
  const mll = RUNTIME.win.__gosx_scene3d_neural_mll_api;
  const specs: Array<[string, number[], string]> = [
    ["scene3d-neural-denoise-q8.mll", [16, 32, 16, 4], "neural_denoise"],
    ["scene3d-splat-relight-q8.mll", [12, 24, 24, 4], "splat_relight"],
    ["scene3d-brdf-velvet-q8.mll", [6, 32, 32, 3], "brdf_velvet"],
    ["scene3d-brdf-iridescent-q8.mll", [6, 32, 32, 3], "brdf_iridescent"],
    ["scene3d-sky-ibl-q8.mll", [16, 32, 32, 4], "sky_ibl"],
  ];

  for (const [file, dims, kind] of specs) {
    const bytes = fs.readFileSync(path.join(MODELS_DIR, file));
    const parsed = mll.parseShaderMLL(bytes, dims);
    assert.equal(parsed.format, "mll");
    assert.equal(parsed.config.kind, kind);
    assert.deepEqual(Array.from(parsed.config.dims), dims);
    assert.equal(parsed.storageDTypes.w1, "q8");
    for (let i = 0; i < parsed.packedWeights.length; i++) {
      assert.ok(Number.isFinite(parsed.packedWeights[i]), `${file} weight[${i}] not finite`);
    }
  }
});

test("trained ML shader models produce valid finite inference predictions", () => {
  const mll = RUNTIME.win.__gosx_scene3d_neural_mll_api;

  // Denoiser responds strongly to disocclusion vs clean history match
  const dn = mll.parseShaderMLL(fs.readFileSync(path.join(MODELS_DIR, "scene3d-neural-denoise-q8.mll")), [16, 32, 16, 4]);
  const cleanOut = mll.evalShaderMLPJS(dn, [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0, 1, 0, 0.3, 0.05, 0.5, 0.01, 0.0, 0.6, 0.01]);
  const disoccOut = mll.evalShaderMLPJS(dn, [0.5, 0.5, 0.5, 0.1, 0.1, 0.1, 0, 1, 0, 0.3, 0.35, 0.5, 0.7, 1.0, 0.6, 0.12]);
  const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));
  assert.ok(sigmoid(cleanOut[3]!) > sigmoid(disoccOut[3]!), "clean frame should trust history more than disoccluded frame");

  // Velvet and Iridescent BRDFs return bounded finite values
  for (const fname of ["scene3d-brdf-velvet-q8.mll", "scene3d-brdf-iridescent-q8.mll"]) {
    const brdf = mll.parseShaderMLL(fs.readFileSync(path.join(MODELS_DIR, fname)), [6, 32, 32, 3]);
    const out = mll.evalShaderMLPJS(brdf, [0.85, 0.6, 0.7, 0.9, 0.35, 0.5]);
    assert.equal(out.length, 3);
    assert.ok(out.every((v: number) => Number.isFinite(v) && v >= -0.25 && v <= 3.0), `${fname} out=${out}`);
  }

  // Sky IBL predictor gives higher zenith blue at noon than night
  const sky = mll.parseShaderMLL(fs.readFileSync(path.join(MODELS_DIR, "scene3d-sky-ibl-q8.mll")), [16, 32, 32, 4]);
  const noon = mll.evalShaderMLPJS(sky, [0, 1, 0, 0, 0.95, 0.3, 0.95, 0.2, 0.0, 0.2, 0.25, 0.2, 0.0, 1.0, 0.95, Math.exp(-4)]);
  const dusk = mll.evalShaderMLPJS(sky, [0, 1, 0, 1, 0.0, 0.0, 0.0, 0.2, 0.0, 0.2, 0.25, 0.2, 0.0, 1.0, 0.0, Math.exp(-4)]);
  assert.ok(noon[2]! > dusk[2]!, "noon zenith should be brighter in blue channel than sunset zenith");
});

test("splat geometric normal extractor handles shortest axis and NeDO quaternion orientation", () => {
  const sr = RUNTIME.win.__gosx_scene3d_splat_relight_api;
  // Identity quat (1, 0, 0, 0), smallest axis is Y -> (0, 1, 0)
  const n1 = sr.extractSplatGeometricNormalJS([0.2, 0.01, 0.2], [1, 0, 0, 0], [0, 1, 0]);
  assert.ok(Math.abs(n1[1] - 1) < 1e-5);
  // Flip toward viewer when viewDir points opposite (-Y)
  const nFlip = sr.extractSplatGeometricNormalJS([0.2, 0.01, 0.2], [1, 0, 0, 0], [0, -1, 0]);
  assert.ok(Math.abs(nFlip[1] + 1) < 1e-5);
});

test("ML shader activations clamp extreme inputs and IBL safely handles zero sun direction", () => {
  for (const shader of [
    RUNTIME.win.__gosx_scene3d_nrc_api.WGSL_NRC_QUERY,
    RUNTIME.win.__gosx_scene3d_neural_brdf_api.WGSL_NEURAL_BRDF_BAKE,
    RUNTIME.win.__gosx_scene3d_neural_ibl_api.WGSL_NEURAL_IBL_RADIANCE,
  ]) {
    assert.match(shader, /clamp\(x, -10\.0, 10\.0\)/);
  }
  assert.match(RUNTIME.win.__gosx_scene3d_neural_ibl_api.WGSL_NEURAL_IBL_RADIANCE, /sunLen > 0\.000001/);
  const { device } = makeMockDevice();
  const ibl = RUNTIME.win.__gosx_scene3d_neural_ibl_api.createNeuralIBLPredictor(device, { radianceSize: 8, mipLevels: 5 });
  assert.equal(ibl.getStats().mipLevels, 4);
  assert.doesNotThrow(() => ibl.encode(device.createCommandEncoder(), { sunDirection: [0, 0, 0] }));
  ibl.dispose();
});

test("evalNRCStepJS trains first-layer weights and produces finite predictions", () => {
  const nrc = RUNTIME.win.__gosx_scene3d_nrc_api;
  const hashSize = 256;
  const grid = new Float32Array(8 * hashSize * 2);
  const weights = new Float32Array(1891);
  for (let i = 0; i < 1888; i++) weights[i] = Math.sin(i * 0.37) * 0.08;
  const before = weights.slice(0, 736);
  const result = nrc.evalNRCStepJS(grid, weights, hashSize, [0.42, 0.31, 0.65], [0, 1, 0], [1.2, 0.6, 0.3], 0.02);
  assert.ok(result.pred.every((v: number) => Number.isFinite(v)) && Number.isFinite(result.mse));
  assert.ok(weights.slice(0, 736).some((v: number, i: number) => v !== before[i]), "w1 and b1 should update during the step");
});

test("NRC hash grid + online SGD reduces MSE on target radiance signal", () => {
  const nrc = RUNTIME.win.__gosx_scene3d_nrc_api;
  const hashSize = 256;
  const grid = new Float32Array(8 * hashSize * 2);
  const w = new Float32Array(1891);
  for (let i = 0; i < 1888; i++) w[i] = Math.sin(i * 0.37) * 0.08;

  const first = nrc.evalNRCStepJS(grid, w, hashSize, [0.42, 0.31, 0.65], [0, 1, 0], [1.2, 0.6, 0.3], 0.08);
  let last = first;
  for (let s = 0; s < 25; s++) {
    last = nrc.evalNRCStepJS(grid, w, hashSize, [0.42, 0.31, 0.65], [0, 1, 0], [1.2, 0.6, 0.3], 0.08);
  }
  assert.ok(last.mse < first.mse * 0.25, `expected NRC MSE to drop sharply: ${first.mse} -> ${last.mse}`);
});

test("All 5 WebGPU ML shader controllers load MLL weights, encode compute passes, and dispose cleanly", () => {
  const { device, dispatches, destroyed } = makeMockDevice();
  const dummyBuf = device.createBuffer({ size: 4096 });
  const dummyView = device.createTexture({}).createView();
  const enc = device.createCommandEncoder();

  // 1. Neural Denoiser
  const dn = RUNTIME.win.__gosx_scene3d_neural_denoise_api.createNeuralDenoiser(device, { width: 128, height: 64 });
  dn.loadWeights(fs.readFileSync(path.join(MODELS_DIR, "scene3d-neural-denoise-q8.mll")));
  dn.encode(enc, { noisyView: dummyView, historyView: dummyView, albedoView: dummyView, normalRoughView: dummyView, depthMotionView: dummyView, outputView: dummyView });
  assert.equal(dn.getStats().format, "mll");
  dn.dispose();

  // 2. Neural Radiance Cache
  const nrc = RUNTIME.win.__gosx_scene3d_nrc_api.createNeuralRadianceCache(device, { hashSize: 512 });
  nrc.encodeTrain(enc, dummyBuf, 128);
  nrc.encodeQuery(enc, dummyBuf, dummyBuf, 256);
  assert.equal(nrc.getStats().stepIndex, 1);
  nrc.dispose();

  // 3. Splat Relighter
  const sr = RUNTIME.win.__gosx_scene3d_splat_relight_api.createSplatRelighter(device);
  sr.loadWeights(fs.readFileSync(path.join(MODELS_DIR, "scene3d-splat-relight-q8.mll")));
  sr.encode(enc, dummyBuf, dummyBuf, 1024);
  assert.equal(sr.getStats().format, "mll");
  sr.dispose();

  // 4. Neural BRDF
  const brdf = RUNTIME.win.__gosx_scene3d_neural_brdf_api.createNeuralBRDFSystem(device, { lutSize: 64, layers: 4 });
  brdf.bakeFromMLL(fs.readFileSync(path.join(MODELS_DIR, "scene3d-brdf-iridescent-q8.mll")), enc, 0.7);
  assert.equal(brdf.getStats().kind, "brdf_iridescent");
  brdf.dispose();

  // 5. Neural Sky IBL
  const ibl = RUNTIME.win.__gosx_scene3d_neural_ibl_api.createNeuralIBLPredictor(device, { radianceSize: 32, irradianceSize: 16, mipLevels: 3 });
  ibl.loadWeights(fs.readFileSync(path.join(MODELS_DIR, "scene3d-sky-ibl-q8.mll")));
  ibl.encode(enc, { sunDirection: [0.3, 0.7, 0.5] });
  assert.equal(ibl.getStats().mipLevels, 3);
  ibl.dispose();

  assert.ok(dispatches.length >= 9, `expected >= 9 ML compute dispatches, got ${dispatches.length}`);
  assert.ok(destroyed.length >= 10, `expected GPU resources to be destroyed on dispose`);
});

test("pathtracer-wgpu and gi-wgpu preserve opt-in ML shader flags (default false)", () => {
  const { win } = loadRuntimeModules(["gpu-bvh-wgpu.ts", "pathtracer-wgpu.ts", "gi-wgpu.ts"]);
  const { device } = makeMockDevice();

  const pt = win.__gosx_scene3d_pathtracer_wgpu_api.createController(device, { config: { width: 64, height: 64 } });
  assert.equal(pt.getConfig().neuralDenoise, false);
  const ptOn = win.__gosx_scene3d_pathtracer_wgpu_api.createController(device, { config: { width: 64, height: 64, neuralDenoise: true, neuralUpscaleScale: 1.5 } });
  assert.equal(ptOn.getConfig().neuralDenoise, true);
  assert.equal(ptOn.getConfig().neuralUpscaleScale, 1.5);
  pt.dispose();
  ptOn.dispose();

  const gi = win.__gosx_scene3d_gi_wgpu_api.createController(device, { config: { width: 64, height: 64 } });
  assert.equal(gi.getConfig().nrcEnabled, false);
  const giOn = win.__gosx_scene3d_gi_wgpu_api.createController(device, { config: { width: 64, height: 64, nrcEnabled: true } });
  assert.equal(giOn.getConfig().nrcEnabled, true);
  gi.dispose();
  giOn.dispose();
});
