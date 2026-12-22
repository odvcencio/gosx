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

function loadClassic(relPath: string): any {
  const source = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const win: any = {};
  const ctx: any = {
    window: win,
    globalThis: win,
    console,
    Math,
    Number,
    Boolean,
    Object,
    Array,
    Map,
    WeakMap,
    Set,
    Float32Array,
    Uint32Array,
    Uint8Array,
    ArrayBuffer,
    DataView,
    GPUBufferUsage: { UNIFORM: 64, STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16, COPY_DST: 2 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
  };
  win.globalThis = win;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return win;
}

function makeMockDevice(hasF16: boolean): { device: any; shaderCodes: { label: string; code: string }[] } {
  const shaderCodes: { label: string; code: string }[] = [];
  const device = checkGPUBindings({
    features: { has: (name: string) => hasF16 && name === "shader-f16" },
    queue: { writeBuffer() {}, writeTexture() {} },
    createBuffer(desc: any) { return { ...desc, destroy() {} }; },
    createBindGroupLayout(desc: any) { return { desc }; },
    createPipelineLayout(desc: any) { return { desc }; },
    createBindGroup(desc: any) { return { desc }; },
    createShaderModule(desc: any) { shaderCodes.push({ label: String(desc.label), code: String(desc.code) }); return { code: desc.code }; },
    createComputePipeline(desc: any) { return { desc, getBindGroupLayout: () => ({}) }; },
  });
  return { device, shaderCodes };
}

test("NRC gates shader-f16 by device feature, uses 2-level coarse+fine hash, and exposes telemetry", () => {
  const win = loadClassic("client/runtime/scene3d/neural-radiance-cache-wgpu.ts");
  const api = win.__gosx_scene3d_nrc_api;
  assert.ok(api);

  const f32 = makeMockDevice(false);
  const nrc32 = api.createNeuralRadianceCache(f32.device, { hashSize: 256, lossClamp: 1.5 });
  const f32Query = f32.shaderCodes.find((shader) => shader.label === "nrc-query");
  assert.ok(f32Query);
  assert.equal(f32Query!.code.startsWith("enable f16;"), false);
  assert.match(f32Query!.code, /coarseSlot/);
  assert.match(f32Query!.code, /fineSlot/);
  assert.equal(nrc32.getStats().hashLevels, 2);
  assert.equal(nrc32.getStats().shaderF16, false);

  const enc = {
    beginComputePass() {
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
  };
  nrc32.encodeTrain(enc, {}, 16);
  nrc32.encodeQuery(enc, {}, {}, 32);
  const stats = nrc32.getStats();
  assert.equal(stats.telemetry.queryCount, 32);
  assert.equal(stats.telemetry.trainedSampleCount, 16);
  assert.equal(stats.telemetry.lastTrainBatch, 16);
  nrc32.reset();
  assert.equal(nrc32.getStats().telemetry.queryCount, 0);

  const f16 = makeMockDevice(true);
  const nrc16 = api.createNeuralRadianceCache(f16.device, { hashSize: 256 });
  const f16Query = f16.shaderCodes.find((shader) => shader.label === "nrc-query");
  assert.ok(f16Query);
  assert.equal(f16Query!.code.startsWith("enable f16;"), true);
  assert.match(f16Query!.code, /f32\(f16\(x\)\)/);
  assert.equal(nrc16.getStats().shaderF16, true);
});

test("Hair Marschner WGSL includes dual-scatter terms and SSS includes thickness-map transmittance", () => {
  const win = loadClassic("client/runtime/scene3d/hair-sss-wgpu.ts");
  const api = win.__gosx_scene3d_hair_sss_wgpu_api;
  assert.ok(api);

  const hairWGSL = String(api.WGSL_MARSCHNER_HAIR_WGSL);
  assert.match(hairWGSL, /forwardScatter/);
  assert.match(hairWGSL, /backScatter/);
  assert.match(hairWGSL, /singleScatter \+ forwardScatter \+ backScatter/);

  const sssWGSL = String(api.WGSL_SSS_SEPARABLE_CS);
  assert.match(sssWGSL, /thicknessMap/);
  assert.match(sssWGSL, /thicknessDelta \/ thicknessMap/);
});

test("area lights take arrays and the vectors and shapes that Go sends", () => {
  const api = loadClassic("client/runtime/scene3d/hair-sss-wgpu.ts").__gosx_scene3d_hair_sss_wgpu_api;
  const pack = (light: Record<string, unknown>) => {
    const { buffer, count } = api.packAreaLights([{ width: 2, height: 1, ...light }]);
    assert.equal(count, 1);
    return { vectors: Array.from(buffer.slice(0, 11)), kind: new Uint32Array(buffer.buffer)[11] };
  };
  // Go leaves out zero components.
  const fromGo = pack({ shape: "tube", position: { x: 1, z: 3 }, direction: { x: -1 }, tangent: { y: 1 } });
  assert.deepEqual(fromGo, { vectors: [1, 0, 3, 2, -1, 0, 0, 1, 0, 1, 0], kind: 2 });
  assert.deepEqual(pack({ kind: "tube", position: [1, 0, 3], direction: new Float32Array([-1, 0, 0]), tangent: [0, 1, 0] }), fromGo);
  assert.deepEqual(pack({}), { vectors: [0, 2, 0, 2, 0, -1, 0, 1, 1, 0, 0], kind: 0 }, "the default hangs overhead and faces down");
});
