import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts: any = require("../runtime/node_modules/typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function transpile(source: string, fileName: string): string {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, strict: true },
  }).outputText;
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

const sceneRendererModules: string[] = [];

function rendererModules(): string[] {
  if (sceneRendererModules.length === 0) {
    readSceneRendererBackendSrc("webgpu", {
      readSource(sourcePath: string): string {
        const relativePath = sourcePath.startsWith("../runtime/")
          ? path.join("client/runtime", sourcePath.slice("../runtime/".length))
          : path.join("client/js", sourcePath);
        const source = readRepoFile(relativePath);
        sceneRendererModules.push(source);
        return source;
      },
    });
  }
  return sceneRendererModules;
}

function findRendererModule(match: (source: string) => boolean): string {
  const source = rendererModules().find(match);
  if (source === undefined) throw new Error("renderer module is registered in the WebGPU source set");
  return source;
}

test("lazy GI and path tracer outputs are handed through transparency and post processing", () => {
  const hdrView = { name: "hdr" };
  const giView = { name: "gi" };
  const pathView = { name: "path" };
  const calls: { gi?: any; pathTracer?: any } = {};
  const window = {
    __gosx_scene3d_gi_wgpu_api: {
      renderGIFrame(context: any) { calls.gi = context; return { outputView: giView }; },
    },
    __gosx_scene3d_pathtracer_wgpu_api: {
      renderPathTracerFrame(context: any) { calls.pathTracer = context; return { outputView: pathView }; },
    },
  };
  const context = vm.createContext({ window, Array, Boolean, Object, Promise });
  const dispatchSource = readWebGPULazyDispatchSource();
  vm.runInContext(transpile(dispatchSource, "renderer-dispatch.ts"), context);
  const copies: unknown[][] = [];
  const state = { device: {}, postProcessor: { copySceneColor(_encoder: unknown, from: unknown, to: unknown) { copies.push([from, to]); } } };
  const frame = {
    bundle: { environment: { gi: true, pathTracer: true }, lights: [] },
    postTarget: { colorView: hdrView },
  };

  const output = (context as any).wgpuLazyPostFrame(state, {}, frame);
  assert.equal(calls.gi?.colorView, hdrView);
  assert.equal(calls.pathTracer?.colorView, giView);
  for (const call of [calls.gi, calls.pathTracer]) assert.equal(call?.hdrOutputView ?? call?.outputView, undefined, "a compute pass cannot write the texture it reads");
  assert.deepEqual(copies, [[pathView, hdrView]], "the last output goes back into the scene target");
  assert.equal(output, hdrView);

  const renderer = readSceneRendererBackendSrc("webgpu");
  assert.match(renderer, /var lazyColor = wgpuLazyPostFrame\(s, encoder, f\) \|\| f\.postTarget\.colorView/);
  assert.match(renderer, /wgpuCompositeFrameTransparency\(pp, encoder, lazyColor, f\)/);
  assert.match(renderer, /ta\.resolve\(encoder, effects, \{ colorView: hdrColor/);
});

test("material prep stamps reuse unchanged state and invalidate nested material or texture edits", () => {
  const passes = findRendererModule((source) => source.includes("var WGPU_MATERIAL_PREP_FIELDS"));
  const start = passes.indexOf("  var WGPU_MATERIAL_PREP_FIELDS");
  const end = passes.indexOf("  function wgpuMaterialTextureGeneration", start);
  assert.ok(start >= 0 && end > start, "material prep helper block is present");
  const helperSource = passes.slice(start, end) + "\nglobalThis.__wgpuMaterialPrep = wgpuMaterialPrepSignature;";
  const poisonedJSON = { stringify() { throw new Error("material prep must not serialize on the hot path"); } };
  const context = vm.createContext({ JSON: poisonedJSON });
  vm.runInContext(transpile(helperSource, "renderer-passes.ts"), context);
  const prep = (context as any).__wgpuMaterialPrep as (material: any) => number;
  const material: any = {
    color: [1, 0.5, 0.25],
    version: 1,
    textureDescriptors: { base: { uri: "base.png", sampler: { minFilter: "linear" } } },
  };

  const initial = prep(material);
  assert.equal(prep(material), initial, "unchanged calls keep the version stamp");
  material.color[0] = 0.75;
  const colorEdit = prep(material);
  assert.notEqual(colorEdit, initial, "nested material values invalidate the cache");
  assert.equal(prep(material), colorEdit);
  material.textureDescriptors.base.sampler.minFilter = "nearest";
  const samplerEdit = prep(material);
  assert.notEqual(samplerEdit, colorEdit, "nested sampler edits invalidate the cache");
  material.textureDescriptors.normal = { uri: "normal.png" };
  const textureAdded = prep(material);
  assert.notEqual(textureAdded, samplerEdit, "texture descriptor additions invalidate the cache");
  delete material.textureDescriptors.normal;
  assert.notEqual(prep(material), textureAdded, "texture descriptor removals invalidate the cache");
});

// The fast path is revision-stamped and intentionally avoids per-call arrays and serialization.

test("material prep implementation preserves the tracked PBR property list", () => {
  const passes = findRendererModule((source) => source.includes("var WGPU_MATERIAL_PREP_FIELDS"));
  assert.match(passes, /var WGPU_MATERIAL_PREP_FIELDS = \[.*?"clearcoatRoughness".*?"anisotropyRotation".*?"neuralBRDF"/);
  assert.match(passes, /WGPU_MATERIAL_PREP_CACHE = new WeakMap\(\)/);
});
