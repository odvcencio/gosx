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

test("area lights take the radius, tangent, colour and shape that were asked for", () => {
  const win = loadClassic("client/runtime/scene3d/hair-sss-wgpu.ts");
  // The renderer's colour parser, reduced to the two forms used here.
  win.__gosx_scene3d_api = {
    sceneColorRGBA: (value: string, fallback: number[]) => value === "#f00" || value === "rgb(255, 0, 0)" ? [1, 0, 0, 1] : fallback,
  };
  const api = win.__gosx_scene3d_hair_sss_wgpu_api;
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: string) => warnings.push(message);
  try {
    // Slots: 3 width, 7 height (the radius of a tube), 8..10 tangent, 12..14 colour.
    for (const [name, light, slots, want] of [
      ["a tube radius", { shape: "tube", width: 3, radius: 0.12 }, [3, 7], [3, 0.12]],
      ["a tube radius over its height", { shape: "tube", width: 3, height: 1, radius: 0.5 }, [3, 7], [3, 0.5]],
      ["a disk radius over its width", { shape: "disk", width: 4, radius: 0.5 }, [3, 7], [1, 1]],
      ["a tube tangent along its facing", { shape: "tube", tangent: { y: 1 } }, [8, 9, 10], [0, 1, 0]],
      ["a tube facing along X without a tangent", { shape: "tube", direction: { x: 1 } }, [8, 9, 10], [0, 0, 1]],
      ["a short hex colour", { color: "#f00" }, [12, 13, 14], [1, 0, 0]],
      ["an rgb() colour", { color: "rgb(255, 0, 0)" }, [12, 13, 14], [1, 0, 0]],
      ["a named colour, which is reported", { id: "a", color: "red" }, [12, 13, 14], [1, 1, 1]],
      ["an unknown shape, which is reported", { id: "b", shape: "hexagon" }, [3, 7], [0.5, 0.5]],
    ] as const) {
      const { buffer } = api.packAreaLights([light]);
      assert.deepEqual(slots.map((slot) => Math.round(buffer[slot] * 1000) / 1000), want, name);
    }
    assert.equal(api.packAreaLights(Array.from({ length: 40 }, () => ({}))).count, 32);
    api.packAreaLights(Array.from({ length: 40 }, () => ({})));
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warnings.map((message) => message.replace("[gosx] scene3d area light: ", "")), [
    '"red" is not a hex or rgb() colour, so the light is white',
    '"hexagon" is not a shape, so b is drawn as a rectangle',
    "40 area lights declared; the first 32 are drawn",
  ]);
});

test("a shadow-casting area light borrows a dark spot light for its shadow map", () => {
  const api = loadClassic("client/runtime/scene3d/hair-sss-wgpu.ts").__gosx_scene3d_hair_sss_wgpu_api;
  const sun = { kind: "directional" };
  const lights = [sun];
  assert.equal(api.areaShadowLights(lights, [{}]), lights, "without shadows the list is left alone");
  const [first, shadow, ...rest] = api.areaShadowLights(lights, [{}, { castShadow: true, position: { y: 3 }, direction: { x: 1 } }]);
  assert.equal(first, sun);
  assert.equal(rest.length, 0);
  assert.deepEqual([shadow.kind, shadow.areaLight, shadow.intensity, shadow.castShadow, shadow.y, shadow.directionX], ["spot", 1, 0, true, 3, 1]);
});
