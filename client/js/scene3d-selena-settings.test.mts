import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const here = path.dirname(fileURLToPath(import.meta.url));

const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

function source(name: string): string {
  if (name === "webgl" || name === "webgpu") return readSceneRendererBackendSrc(name);
  return fs.readFileSync(path.join(here, name), "utf8");
}

// load runs the named functions of a source file in a context with the given globals.
function load(file: string, names: string[], globals: Record<string, unknown> = {}): any {
  const tree = ts.createSourceFile(file, source(file), ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: any) => {
    if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) found.push(node.getText(tree));
    else ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.equal(found.length, names.length, "missing one of " + names.join(", ") + " in " + file);
  const context = vm.createContext({ sceneNumber: (v: unknown, d: number) => Number.isFinite(Number(v)) ? Number(v) : d, ...globals });
  vm.runInContext(ts.transpileModule(found.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return context;
}

const CORE = "bootstrap-src/10-runtime-scene-core.ts";

const surfaceMaterial = (surface: object, more: object = {}) => ({
  kind: "custom", shaderBackend: "selena", shaderLayout: { kind: "surface", surface: { abi: "selena.surface.v1", ...surface } }, ...more,
});

test("a surface record decides whether the opaque scene is captured behind it", () => {
  const context = load("bootstrap-src/16c-scene-shared-pbr.ts", ["sceneTransmissionMaterial"],
    load(CORE, ["sceneMaterialIsSelenaSurface"]));
  for (const [name, material, want] of [
    ["a record that transmits", surfaceMaterial({ transmits: true }), true],
    ["a record that does not", surfaceMaterial({ transmits: false }, { transmission: 0.5 }), false],
    ["an unlit surface", surfaceMaterial({ transmits: true }, { unlit: true }), false],
    ["a standard material", { kind: "standard", transmission: 0.5 }, true],
    ["a custom material with shaders", { kind: "custom", customFragment: "x", transmission: 0.5 }, false],
  ] as const) {
    assert.equal(context.sceneTransmissionMaterial(material), want, name);
  }
});

test("a linear albedo becomes the sRGB color of the material", () => {
  const context = load(CORE, ["sceneAlbedoColor"]);
  assert.equal(context.sceneAlbedoColor([1, 0.2158605, 0]), "#ff8000");
  assert.equal(context.sceneAlbedoColor(undefined), "");
  assert.match(source(CORE), /sceneAlbedoColor\(item\.albedo\)/);
});

test("a surface material stays out of the rigid batches, which draw the standard shader", () => {
  const context = load(CORE, ["sceneRigidImportedBatchCandidate", "sceneMaterialIsSelenaSurface"], {
    sceneRegisteredMaterialProfile: () => null, normalizeSceneMaterialKind: (k: string) => k, sceneObjectMaterialKindValue: (o: any) => o.kind,
    sceneMeshGeometryRevision: () => 1, sceneRigidImportedBatchDescriptors: new WeakMap(), sceneMaterialProfileRegistryVersion: 1,
    sceneObjectMaterialInputKeys: [], sceneCSSVarReference: () => false, sceneObjectMaterialProfile: (o: any) => o.material,
    sceneMeshObjectEffectivelyInvisible: () => false, sceneMaterialUsesAuthoredMeshShader: () => false,
    sceneWorldObjectRenderPass: () => "opaque", sceneOverlayMode: () => "", sceneMaterialSuppressesGeneratedWireSegments: () => true,
    sceneMaterialProfileKey: () => "k", sceneMeshCanRetainLocalGeometry: () => true, sceneObjectModelMatrix: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], sceneAffineDeterminant: () => 1,
    sceneTransformMeshBounds: () => ({}), sceneBoundsViewCulled: () => ({}), sceneMeshLocalBounds: () => ({}),
  });
  const object = (material: object) => ({
    material, vertices: {}, _rigidMaterialProfileStable: true, _rigidSharedAppearance: true, pickable: false,
  });
  const bundle = { rigidImportedBatchesEnabled: true };
  assert.ok(context.sceneRigidImportedBatchCandidate(bundle, {}, object({ kind: "standard" }), 0));
  assert.equal(context.sceneRigidImportedBatchCandidate(bundle, {}, object(surfaceMaterial({})), 0), null);
});

test("model material overrides carry the specular variants of a Selena material", () => {
  const text = source("../runtime/scene3d/model-hydration.ts");
  for (const list of ["SCENE_MATERIAL_OVERRIDE_SOURCE_KEYS", "SCENE_MATERIAL_OVERRIDE_AFTER_UNLIT_KEYS"]) {
    const keys = JSON.parse(text.match(new RegExp(list + " = (\\[.*\\]);"))![1]);
    for (const key of ["specularFragmentGLSL", "specularFragmentWGSL"]) assert.ok(keys.includes(key), list + " lacks " + key);
  }
});

test("WebGL2 reads override values by @id as WebGPU does", () => {
  const context = load("webgl", ["sceneWebGLSelenaEmitOverrides", "sceneWebGLSelenaOverrideVal"], {
    sceneWebGLSelenaSurfaceMeta: (m: any) => m.shaderLayout.surface,
  });
  const spec = { name: "amount", type: "f32", default: 0, id: 7 };
  for (const [name, material] of [
    ["compiled constants", surfaceMaterial({ overrides: [spec], stageConstants: { fragment: { 7: 2 } } })],
    ["a runtime value", surfaceMaterial({ overrides: [spec] }, { shaderOverrides: { amount: 2 } })],
  ] as const) {
    assert.match(context.sceneWebGLSelenaEmitOverrides(material, "fragment", ""), /#define amount 2\.0/, name);
  }
});

test("a map whose descriptor names another channel is copied to the sampled one", () => {
  const data = new Uint8ClampedArray([10, 20, 30, 40]);
  class Canvas {
    width = 1; height = 1;
    getContext() {
      return { drawImage() {}, getImageData: () => ({ data }), putImageData() {} };
    }
  }
  const context = load("bootstrap-src/16c3-scene-data-texture-shims.ts", ["sceneTextureChannelSource"], { OffscreenCanvas: Canvas });
  const image = { width: 1, height: 1 };
  assert.equal(context.sceneTextureChannelSource(image, { role: "roughness", channels: "g" }), image);
  assert.equal(context.sceneTextureChannelSource(image, { role: "base-color", channels: "r" }), image);
  assert.notEqual(context.sceneTextureChannelSource(image, { role: "roughness", channels: "a" }), image);
  assert.deepEqual(Array.from(data), [10, 40, 30, 40]);
});

test("a data texture entry binds the texture param of the same name", () => {
  const material = { textureDescriptors: { data: { ramp: { uri: "/ramp.png" } } } };
  for (const [file, name] of [["webgl", "sceneSelenaTextureURL"], ["webgpu", "wgpuSceneSelenaTextureURL"]]) {
    const context = load(file, [name], { sceneSelenaMaterialValue: () => undefined, sceneSelenaParseResourceRef: () => null });
    assert.equal(context[name](material, { name: "ramp" }, 0), "/ramp.png", file);
  }
});

test("a hook uniform may carry a name the PBR module already uses", () => {
  const names = ["sceneWebGPUHookCode", "sceneWebGPUHookSource", "sceneWebGPUHookFragment", "sceneWebGPUHookVertex", "sceneWebGPUHookUniforms"];
  const context = load("webgpu", names, {
    SCENE_WEBGPU_VERTEX_HOOK: "fn gosxApplyCustomVertex(position: ptr<function, vec3f>, normal: ptr<function, vec3f>, uv: ptr<function, vec2f>)",
    SCENE_WEBGPU_FRAGMENT_HOOK: "fn gosxApplyCustomFragment(color: ptr<function, vec3f>, opacity: ptr<function, f32>, normal: vec3f, worldPosition: vec3f, uv: vec2f)",
    WGSL_PBR_FRAGMENT: "fn gosxPBRColor(in: VertexOutput) -> vec4f { if (u) { gosxLastDiffuseAlbedo = vec4f(albedo, 1.0); return vec4f(color, select(blendOpacity, 1.0, alphaEnabled)); } return vec4f(color, select(blendOpacity, 1.0, alphaEnabled)); }",
    WGSL_PBR_VERTEX: "@vertex fn vertexMain(in: VertexInput) -> VertexOutput { var out: VertexOutput; out.p = in.position; return out; }",
    sceneWebGPUDetailFragment: (source: string) => source,
  });
  const uniforms = context.sceneWebGPUHookUniforms({ material: 0.7, color: [1, 0, 0] }, 2);
  const code = context.sceneWebGPUHookCode({}, { customFragmentWGSL: "color.g += material + geo.material + color.r;" }, uniforms, false).fragment;
  assert.doesNotMatch(code, /var<private> (material|color)\b/);
  assert.match(code, /gosxU_color\.g \+= gosxU_material \+ geo\.material \+ gosxU_color\.r;/);
  assert.match(code, /gosxU_material = gosxCustom\.gosxU_material;/);
});

test("a hand-written shader that has compiled asks for a frame, and for its pipeline before that frame", async () => {
  let frames = 0;
  const context = load("webgpu", ["sceneWebGPUHookVariant", "sceneWebGPUBuildHookVariant", "sceneWebGPUHasMaterialHooks",
    "sceneWebGPUHookUniforms", "sceneWebGPUWhenCompiled"], { sceneWebGPUHookCode: () => ({ fragment: "f", vertex: "" }) });
  const device = {
    createPipelineLayout: () => ({}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    __gosxPipelineGuard: { changed: () => { frames++; } },
  };
  const pipeState: any = { selenaSurfaces: { variants: new Map() } };
  const material = { kind: "custom", customFragmentWGSL: "color.g = 1.0;" };
  assert.equal(context.sceneWebGPUHookVariant(pipeState, {}, device, material), null, "the standard material draws until then");
  assert.equal(frames, 0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(frames, 1, "a still scene draws no other frame by itself");
  assert.equal(pipeState.hooksReady, 1);
  assert.equal(context.sceneWebGPUHookVariant(pipeState, {}, device, material).ready, true);
});

test("a frame that stops in the middle for a new pipeline keeps the scene on WebGPU", async () => {
  const context = load("webgpu", ["wgpuSubmitPendingFrame"]);
  for (const tracked of [false, true]) {
    const scopes: string[][] = [], uncaptured: string[] = [];
    let passOpen = true, submitted = 0;
    // An untracked frame leaves its pass open, which the browser reports when the encoder finishes.
    const finish = () => { if (passOpen) (scopes.at(-1) || uncaptured).push("locked while a pass is open"); return {}; };
    context.wgpuSubmitPendingFrame({
      frameEncoder: { finish }, framePass: tracked ? { end: () => { passOpen = false; } } : null, frameAbort: tracked ? () => {} : null,
      device: { pushErrorScope: () => { scopes.push([]); }, popErrorScope: async () => scopes.pop()![0] },
      submit: () => { submitted++; }, fail: (_: string, message: string) => { uncaptured.push(message); },
    }, { pipelineValidation: true });
    assert.deepEqual(uncaptured, [], tracked ? "tracked" : "untracked");
    assert.equal(submitted, 1);
    assert.equal(scopes.length, 0, "every scope is closed");
  }
});

test("a batch draws a CustomMaterial's WGSL vertex hook once its instanced stages have compiled", async () => {
  const hook = "fn gosxApplyCustomVertex(position: ptr<function, vec3f>) { (*position).y += lift; }";
  const compiled: string[] = [];
  let frames = 0, broken = false;
  const context = load("webgpu", ["wgpuInstancedHookVariant", "sceneWebGPUHookVertex", "sceneWebGPUHookUniforms", "sceneWebGPUWhenCompiled"], {
    WGSL_PBR_INSTANCED_VERTEX: "@vertex fn vertexMain(in: VertexInput) -> VertexOutput { var out: VertexOutput; out.p = m * in.position; out.c = in.instanceColor; return out; }",
    WGSL_PBR_INSTANCED_CULL_VERTEX: "@vertex fn vertexMain(in: VertexInput) -> VertexOutput { var out: VertexOutput; out.p = m * in.position; out.c = in.pickData; return out; }",
    console: { warn() {} },
  });
  const device = {
    createShaderModule: ({ code }: { code: string }) => {
      compiled.push(code);
      return { getCompilationInfo: async () => ({ messages: broken ? [{ type: "error", message: "no" }] : [] }) };
    },
    __gosxPipelineGuard: { changed: () => { frames++; } },
  };
  const pipeState: any = {};
  const uniforms = context.sceneWebGPUHookUniforms({ lift: 1 }, 2);
  const variant: any = { hook, uniforms };
  assert.equal(context.wgpuInstancedHookVariant(pipeState, device, variant), null, "the standard material draws until then");
  assert.equal(compiled.length, 2);
  for (const code of compiled) {
    assert.match(code, /out\.p = m \* gosxPos;/, "the hook moves the corner before the instance matrix does");
    assert.match(code, /gosxU_lift = gosxCustom\.gosxU_lift;/);
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(frames, 1, "a still scene draws the hook");
  assert.equal(pipeState.hooksReady, 1, "its pipelines are made before that frame");
  assert.equal(context.wgpuInstancedHookVariant(pipeState, device, variant), variant);
  assert.equal(variant.instancedVertexSource, compiled[0], "the GPU-driven draws build theirs from the source");
  assert.equal(compiled.length, 2, "one compile for all batches");

  broken = true;
  const wrong = { hook, uniforms };
  context.wgpuInstancedHookVariant(pipeState, device, wrong);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(context.wgpuInstancedHookVariant(pipeState, device, wrong), null, "a hook that does not compile keeps the standard material");
  const plain = { hook: "", uniforms };
  assert.equal(context.wgpuInstancedHookVariant(pipeState, device, plain), plain, "a fragment hook alone needs no vertex stage");
});

test("a GLSL hook that declares the wind itself still compiles on instances", () => {
  const context = load("webgl", ["sceneWebGLInstancedHookVertex"], {
    SCENE_PBR_INSTANCED_VERTEX_SOURCE: "uniform vec4 u_wind[3];\nvoid main() { vec4 worldPos = m * vec4(a_position, 1.0); }",
    scenePBRCustomUniformDeclarations: () => "",
    scenePBRCustomHookSource: (source: string) => source,
  });
  for (const declaration of ["uniform vec4 u_wind[3];", "uniform highp vec4 u_wind [ 3 ] ;"]) {
    const code = context.sceneWebGLInstancedHookVertex({ customVertex: declaration + "\nvoid gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) { position.x += u_wind[0].x; }" });
    assert.equal(code.match(/uniform[^;]*u_wind/g).length, 1, declaration);
    assert.match(code, /position\.x \+= u_wind\[0\]\.x;/);
  }
});

test("every CSS colour the browser knows is a scene colour", () => {
  const known: Record<string, string> = { red: "#ff0000", "hsl(240 100% 50%)": "#0000ff", "#00ff0080": "rgba(0, 255, 0, 0.5)", "#000000": "#000000", "#ffffff": "#ffffff" };
  let reads = 0;
  const canvas = { getContext: () => ({
    style: "#000000",
    get fillStyle() { return this.style; },
    // A canvas ignores a colour it cannot read.
    set fillStyle(value: string) { reads++; if (known[value]) this.style = known[value]; },
  }) };
  const names = ["sceneColorRGBA", "sceneCSSColorText"];
  const globals = { sceneCSSColorTexts: new Map(), sceneCSSColorContext: undefined, clamp01: (v: number) => Math.min(1, Math.max(0, v)) };
  const context = load("bootstrap-src/11-scene-math.ts", names, { ...globals, document: { createElement: () => canvas } });
  const read = (value: string) => Array.from(context.sceneColorRGBA(value, [1, 1, 1, 0]) as number[]);
  assert.deepEqual(read("red"), [1, 0, 0, 1]);
  assert.deepEqual(read("hsl(240 100% 50%)"), [0, 0, 1, 1]);
  assert.deepEqual(read("#00ff0080"), [0, 1, 0, 0.5]);
  assert.deepEqual(read("no colour"), [1, 1, 1, 0], "text that is no colour keeps the fallback");
  const before = reads;
  read("red");
  read("#123456");
  assert.equal(reads, before, "a colour is read once, and plain hex never asks the canvas");
  // Without a canvas, as in a server-side test, names keep the fallback.
  const bare = load("bootstrap-src/11-scene-math.ts", names, { ...globals, sceneCSSColorTexts: new Map() });
  assert.deepEqual(Array.from(bare.sceneColorRGBA("red", [1, 1, 1, 0]) as number[]), [1, 1, 1, 0]);
});
