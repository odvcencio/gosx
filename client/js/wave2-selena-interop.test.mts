import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readBootstrapAuthoredSources } from "./built-runtime.mts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function sourceBySymbol(needle: string) {
  const hit = readBootstrapAuthoredSources().find((src) => typeof src === "string" && src.includes(needle));
  assert.ok(hit, `expected bootstrap authored source containing ${needle}`);
  return ts.transpileModule(hit, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function makeSandbox() {
  const sandbox: Record<string, unknown> = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    Float32Array,
    Int32Array,
    Uint32Array,
    Uint8Array,
    JSON,
    sceneNumber(v: unknown, d: number) {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    },
    sceneBool(v: unknown, d: boolean) {
      return v == null ? d : !!v;
    },
    sceneColorRGBA(v: unknown, fallback?: number[]) {
      if (Array.isArray(v)) return [v[0] ?? 1, v[1] ?? 1, v[2] ?? 1, v[3] ?? 1];
      return fallback || [1, 1, 1, 1];
    },
    sceneSkyPhysicalParams(_sky: object, out: number[] | Float32Array, offset: number) {
      out[offset + 0] = 0.005;
      out[offset + 4] = 0.002;
      out[offset + 8] = 0.3;
      out[offset + 12] = 0.85;
      return out;
    },
    sceneAffineNormalMatrix() {
      return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    },
    window: {},
  };
  sandbox.globalThis = sandbox;
  return vm.createContext(sandbox);
}

test("Surface hook materials qualify for retainedGeometry, selective bloom, transmission, and planar reflections", () => {
  const ctx = makeSandbox();
  const coreSnippet = `
    function sceneMaterialIsSelenaSurface(material) {
      if (!material || typeof material !== "object") return false;
      if (String(material.shaderBackend || "").trim().toLowerCase() !== "selena") return false;
      const layout = material.shaderLayout;
      return Boolean(layout && layout.kind === "surface" && layout.surface && layout.surface.abi === "selena.surface.v1");
    }
    function sceneMaterialUsesAuthoredMeshShader(material) {
      if (!material || typeof material !== "object" || sceneMaterialIsSelenaSurface(material)) return false;
      if (String(material.shaderBackend || "").trim().toLowerCase() === "selena") return true;
      return Boolean(material.customFragment || material.customFragmentWGSL);
    }
  `;
  vm.runInContext(coreSnippet, ctx);
  vm.runInContext(sourceBySymbol("function sceneSpecularBloomEffects"), ctx);
  vm.runInContext(sourceBySymbol("function sceneTransmissionMaterial"), ctx);
  vm.runInContext(sourceBySymbol("function sceneReflectOpaqueList"), ctx);

  const surfaceMat = {
    shaderBackend: "selena",
    customFragment: "SelenaSurface selenaSurface(SelenaSurfaceGeo g) { ... }",
    customFragmentWGSL: "fn selenaSurface(g: SelenaSurfaceGeo) -> SelenaSurface { ... }",
    transmission: 0.7,
    metalness: 0.0,
    shaderLayout: { kind: "surface", surface: { abi: "selena.surface.v1" } },
  };
  const fullMeshMat = {
    shaderBackend: "selena",
    customFragment: "void main() {}",
    customFragmentWGSL: "fn fragmentMain() {}",
    transmission: 0.7,
    metalness: 0.0,
    shaderLayout: { kind: "mesh" },
  };

  assert.equal(ctx.sceneMaterialIsSelenaSurface(surfaceMat), true);
  assert.equal(ctx.sceneMaterialIsSelenaSurface(fullMeshMat), false);
  assert.equal(ctx.sceneMaterialUsesAuthoredMeshShader(surfaceMat), false);
  assert.equal(ctx.sceneMaterialUsesAuthoredMeshShader(fullMeshMat), true);

  const bloomFiltered = ctx.sceneSpecularBloomEffects(
    { materials: [surfaceMat] },
    [{ kind: "bloom", source: "specular" }],
    "webgpu",
    false,
    null
  );
  assert.equal(bloomFiltered.length, 1, "Surface hook must NOT disable selective bloom");
  assert.equal(ctx.sceneSpecularBloomEffects({ materials: [], computeParticles: [{ renderShaderBackend: "selena" }] }, [{ kind: "bloom", source: "specular" }], "webgpu", false, null).length, 1, "particles leave the specular target empty, so bloom stays on");
  assert.equal(ctx.sceneSpecularBloomEffects({ materials: [], computeParticles: [{}] }, [{ kind: "bloom", source: "specular" }], "webgpu", false, null).length, 1, "built-in particles leave the specular target empty too");

  assert.equal(ctx.sceneTransmissionMaterial(surfaceMat), true, "Surface hook with transmission must trigger transmission pass");
  assert.equal(ctx.sceneTransmissionMaterial(fullMeshMat), false, "Full Selena mesh stays out of standard transmission pass");

  const reflected = ctx.sceneReflectOpaqueList(
    [{ materialIndex: 0 }, { materialIndex: 1 }],
    [surfaceMat, fullMeshMat]
  );
  assert.equal(reflected.length, 1, "Surface hook must be included in planar reflection list");
});

test("Selena lighting block populates extended engine inputs and decodes sRGB lights under LightModel physical", () => {
  const ctx = makeSandbox();
  vm.runInContext(sourceBySymbol("function sceneSelenaFillLighting"), ctx);

  const rec = ctx.sceneSelenaFillLighting(null, {
    cam: { x: 1, y: 2, z: 3 },
    view: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    time: 12.5,
    exposure: 1.75,
    environment: {
      lightModel: "physical",
      ambientColor: [0.5, 0.5, 0.5, 1],
      ambientIntensity: 2.0,
      fogColor: [0.5, 0.5, 0.5, 1],
      fogDensity: 0.04,
      sky: { turbidity: 4 },
      wind: { directionX: 3, directionZ: 4, speed: 5, gust: 0.4, gustScale: 20, gustSpeed: 6, frequency: 1.5 },
    },
    lights: [{ kind: "directional", directionX: 0, directionY: -1, directionZ: 0, color: [0.5, 0.5, 0.5, 1], intensity: 2 }],
    clip: "gpu",
  });

  // 0.5 sRGB in IEC 61966-2-1 is ~0.214041; multiplied by intensity 2 => ~0.428082
  assert.ok(Math.abs(rec.sunColor[0] - 0.428082) < 1e-4, `physical directional sunColor expected ~0.42808, got ${rec.sunColor[0]}`);
  assert.ok(Math.abs(rec.ambient[0] - 0.428082) < 1e-4, `physical ambient expected ~0.42808, got ${rec.ambient[0]}`);
  assert.ok(Math.abs(rec.fog[0] - 0.214041) < 1e-4, `physical fog expected ~0.21404, got ${rec.fog[0]}`);
  assert.equal(rec.exposure, 1.75);
  assert.ok(Math.abs(rec.skyBetaR[0] - 0.005) < 1e-6);
  assert.ok(Math.abs(rec.skyG - 0.85) < 1e-6);
  assert.ok(Math.abs(rec.wind[0] - 0.6) < 1e-6 && Math.abs(rec.wind[1] - 0.8) < 1e-6);
  assert.equal(rec.wind[2], 5);
  assert.equal(rec.wind[3], 12.5);
  assert.ok(Math.abs(rec.windGust[0] - 0.4) < 1e-6 && rec.windGust[1] === 20);
});

test("sceneSelenaUniformData reuses per-owner uniform buffer without cross-owner aliasing", () => {
  const ctx = makeSandbox();
  vm.runInContext(sourceBySymbol("function sceneSelenaLightingValue"), ctx);
  vm.runInContext(sourceBySymbol("function sceneSelenaUniformData"), ctx);

  const layout = {
    uniformBlock: {
      size: 16,
      fields: [{ name: "gain", type: "float", offset: 0, size: 4 }],
    },
  };
  const matA = { shaderLayout: layout, customUniforms: { gain: 3.5 } };
  const matB = { shaderLayout: layout, customUniforms: { gain: 9.0 } };

  const bufA1 = ctx.sceneSelenaUniformData(matA, matA, null, { time: 0 });
  const bufB = ctx.sceneSelenaUniformData(matB, matB, null, { time: 0 });
  const bufA2 = ctx.sceneSelenaUniformData(matA, matA, null, { time: 0 });

  assert.equal(bufA1[0], 3.5);
  assert.equal(bufB[0], 9.0);
  assert.equal(bufA1, bufA2, "same owner should reuse its cached Float32Array across frames");
});

test("WebGPU and WebGL2 SelenaSurface and CustomPost fixes are present in backend bundles", () => {
  const wgpuSrc = readSceneRendererBackendSrc("webgpu");
  const wglSrc = readSceneRendererBackendSrc("webgl");

  assert.match(wgpuSrc, /_gosxEngineTextures/, "WebGPU should wire planarReflection/opaqueColor/opaqueDepth engine views");
  assert.match(wgpuSrc, /passIndex\s*\+\s*":"\s*\+\s*name/, "WebGPU CustomPost uniform buffers must be keyed per pass index");
  assert.match(wgpuSrc, /case\s+SCENE_POST_CUSTOM_POST/, "WebGPU preparePipelines must warm up CustomPost");

  assert.match(wglSrc, /uniforms\.jointTexture\s*=/, "WebGL2 Surface must bind jointTexture for large skinned rigs");
  assert.match(wglSrc, /info\._selenaTexLocs/, "WebGL2 bind Selena textures must cache uniform locations");
  assert.match(wglSrc, /_gosxSelenaEngineTextures/, "WebGL2 must wire planarReflection/opaqueColor/opaqueDepth engine textures");
  assert.match(wglSrc, /bindSelenaMeshAttribute\(gl,\s*selenaProgram,\s*"tangent"/, "WebGL2 full Selena must bind tangent attribute");
});

test("w2-F10: array<mat3> uniform packing pads each column to a four-float slot", () => {
  const ctx = makeSandbox();
  vm.runInContext(sourceBySymbol("function sceneSelenaLightingValue"), ctx);
  vm.runInContext(sourceBySymbol("function sceneSelenaUniformData"), ctx);
  const layout = {
    uniformBlock: {
      size: 96,
      fields: [{ name: "mats", type: "mat3", offset: 0, size: 96, count: 2, stride: 48 }],
    },
  };
  const mat = {
    shaderLayout: layout,
    customUniforms: { mats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18] },
  };
  const buf = ctx.sceneSelenaUniformData(mat, mat, null, { time: 0 });
  // Column starts at float offsets 0,4,8 and 12,16,20 (stride 48 bytes).
  assert.deepEqual([buf[0], buf[4], buf[8]], [1, 4, 7], "first matrix columns");
  assert.deepEqual([buf[12], buf[16], buf[20]], [10, 13, 16], "second matrix columns");
  assert.deepEqual([buf[1], buf[2], buf[5], buf[6], buf[9], buf[10]], [2, 3, 5, 6, 8, 9], "first matrix remaining rows");
  assert.deepEqual([buf[13], buf[14], buf[17], buf[18], buf[21], buf[22]], [11, 12, 14, 15, 17, 18], "second matrix remaining rows");
  assert.equal(buf[3], 0, "column padding stays zero");
  assert.equal(buf[15], 0, "second matrix column padding stays zero");
});
