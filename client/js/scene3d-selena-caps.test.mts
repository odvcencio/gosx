"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import rendererSourceSet from "./scene3d-renderer-source-set.ts";

const { readSceneRendererBackendSrc } = rendererSourceSet as any;
const webgpuSource = readSceneRendererBackendSrc("webgpu");

function extractFn(source: string, name: string) {
  const start = source.indexOf("function " + name + "(");
  assert.ok(start >= 0, "missing " + name);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (!depth) return source.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced braces in " + name);
}

function makeSandbox(): any {
  const sandbox: any = {
    SCENE_WEBGPU_SELENA_SURFACE_ABI: "selena.surface.v1",
    SCENE_WEBGPU_SELENA_SURFACE_ABI_V2: "selena.surface.v2",
    SCENE_WEBGPU_SELENA_SURFACE_ABI_V3: "selena.surface.v3",
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    sceneWebGPUSelenaSurfaceTextures() {},
    sceneWebGPUSelenaSurfaceFragment(source: any, material: any) {
      return source + "\n" + material.customFragmentWGSL;
    },
    sceneWebGPUSelenaOverrideSpecs() { return []; },
  };
  const names = [
    "sceneWebGPUSelenaSurfaceMeta",
    "sceneWebGPUSelenaSurfaceHook",
    "sceneWebGPUSelenaSurfaceVertexHook",
    "sceneWebGPUSelenaSurfaceFields",
    "sceneWebGPUSelenaWGSLRequirements",
    "sceneWebGPUSelenaMissingFeatures",
    "sceneWebGPUSelenaCapabilityDecision",
    "sceneWebGPUSelenaFallbackVariant",
    "sceneWebGPUSelenaModule",
    "sceneWebGPUSelenaSurfaceResources",
    "sceneWebGPUSelenaBuildVariant",
    "sceneWebGPUSelenaSurfaceVariantLookup",
  ];
  const code = names.map((name) => extractFn(webgpuSource, name)).join("\n");
  vm.createContext(sandbox);
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, sandbox);
  return sandbox;
}

function surfaceMaterial(fragment: string): any {
  return {
    shaderBackend: "selena",
    shaderLayout: {
      kind: "surface",
      surface: { abi: "selena.surface.v1" },
      uniformBlock: { fields: [] },
      surfaceTextures: [],
    },
    customFragmentWGSL: fragment,
    customVertexWGSL: "",
  };
}

test("Selena WGSL capability inspection detects directives and both binding-array feature classes", () => {
  const sandbox = makeSandbox();
  const required = sandbox.sceneWebGPUSelenaWGSLRequirements([
    "enable f16;\nenable subgroups;",
    "@group(2) @binding(0) var textures: binding_array<texture_2d<f32>, 8>;",
    "@group(2) @binding(1) var<storage, read> data: binding_array<SurfaceData, 8>;",
  ]);
  assert.deepEqual(Array.from(required).sort(), [
    "shader-f16",
    "storage-resource-binding-array",
    "subgroups",
    "texture-binding-array",
  ]);
  assert.deepEqual(Array.from(sandbox.sceneWebGPUSelenaWGSLRequirements("// enable f16;\nfn standard() {}")), []);
});

test("Selena feature negotiation reads device features and adapter features when needed", () => {
  const sandbox = makeSandbox();
  const device = { features: new Set(["shader-f16", "texture-binding-array"]) };
  assert.deepEqual(Array.from(sandbox.sceneWebGPUSelenaMissingFeatures(device, {}, ["shader-f16", "subgroups"])), ["subgroups"]);
  assert.deepEqual(Array.from(sandbox.sceneWebGPUSelenaMissingFeatures({}, { adapter: { features: new Set(["subgroups"]) } }, ["subgroups"])), []);
});

test("unsupported Selena WGSL selects standard PBR fallback without creating a shader module", () => {
  const sandbox = makeSandbox();
  const resources = sandbox.sceneWebGPUSelenaSurfaceResources();
  let moduleCalls = 0;
  const device = {
    features: new Set(),
    createShaderModule() { moduleCalls++; throw new Error("unsupported shader reached WebGPU"); },
    createBindGroupLayout() { throw new Error("fallback should not allocate Selena layouts"); },
    createPipelineLayout() { throw new Error("fallback should not create a Selena pipeline"); },
  };
  const material = surfaceMaterial("enable f16;\nfn selenaSurface() {};");
  const variant = sandbox.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [{}, {}], {
    fragment: "fn standardPBR() {}",
    vertex: "",
    instanced: "",
  }, false);
  assert.equal(variant, null);
  assert.equal(moduleCalls, 0);
  assert.equal(material._gosxWGPUSurfaceVariant.fallbackVariant, "standard-pbr");
  assert.equal(material._gosxWGPUSurfaceVariant.missingFeatures[0], "shader-f16");
  assert.equal(resources.stats.capabilityNegotiation.selected, "standard-pbr-fallback");
  assert.equal(resources.stats.capabilityNegotiation.fallbacks, 1);
  assert.equal(sandbox.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [{}, {}], {
    fragment: "fn standardPBR() {}", vertex: "", instanced: "",
  }, false), null, "the fallback decision is memoized for the material");
  assert.equal(moduleCalls, 0);
});

test("standard Selena WGSL keeps working on devices without optional features", () => {
  const sandbox = makeSandbox();
  const resources = sandbox.sceneWebGPUSelenaSurfaceResources();
  let moduleCalls = 0;
  const device = {
    features: new Set(),
    createShaderModule(descriptor: any) { moduleCalls++; return { code: descriptor.code }; },
    createPipelineLayout(descriptor: any) { return descriptor; },
  };
  const material = surfaceMaterial("fn selenaSurface() {};");
  const variant = sandbox.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [{}, {}], {
    fragment: "fn standardPBR() {}",
    vertex: "",
    instanced: "",
  }, false);
  assert.ok(variant.fragment);
  assert.equal(moduleCalls, 1);
  assert.equal(resources.stats.capabilityNegotiation.selected, "selena-surface");
  assert.equal(resources.stats.capabilityNegotiation.fallbacks, 0);
});

test("shader module guard refuses unsupported WGSL before calling createShaderModule", () => {
  const sandbox = makeSandbox();
  let moduleCalls = 0;
  const device = { features: new Set(), createShaderModule() { moduleCalls++; } };
  assert.throws(() => sandbox.sceneWebGPUSelenaModule(device, {}, "guard", "enable subgroups;"), /subgroups/);
  assert.equal(moduleCalls, 0);
});
