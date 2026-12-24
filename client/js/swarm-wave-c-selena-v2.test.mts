import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const { createContext } = require("./runtime-test-harness.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(__dirname, "testdata", "selena-surface");

function rendererContext(backend: "webgl" | "webgpu") {
  const env = createContext({});
  for (const file of [
    "10-runtime-primitives.ts",
    "10-runtime-scene-utils.ts",
    "11-scene-math.ts",
    "13-scene-material.ts",
    "16c1-scene-detail.ts",
    "16c2-scene-selena-lighting.ts",
  ]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(
    ts.transpileModule(readSceneRendererBackendSrc(backend), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    env.context,
  );
  return env.context;
}

function validateGLSL(t: TestContext, source: string, ext: string) {
  try {
    execFileSync("glslangValidator", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("glslangValidator not on PATH");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-surface-v2-"));
  try {
    const file = path.join(dir, "shader" + ext);
    fs.writeFileSync(file, source);
    execFileSync("glslangValidator", [file], { stdio: "pipe" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface SurfaceV2Options { outputs?: string[]; abi?: string; noParams?: boolean; displace?: boolean; displaceGLSL?: string; displaceWGSL?: string }
interface SurfaceLayout {
  surface: { version?: number; outputs?: string[]; abi?: string; displace?: boolean };
  uniformBlock: { size: number; fields: object[]; defaults: unknown[] };
}
interface SurfaceMaterial {
  kind: string; shaderBackend: string; shaderLayout: SurfaceLayout;
  customFragment: string; customFragmentWGSL: string; customVertex?: string; customVertexWGSL?: string;
  customUniforms: Record<string, string | number | number[]>;
}

function makeSurfaceV2Material(opts: SurfaceV2Options = {}) {
  const layout: SurfaceLayout = JSON.parse(fs.readFileSync(path.join(fixtureDir, "rock.layout.json"), "utf8"));
  layout.surface.version = 2;
  layout.surface.outputs = opts.outputs || [
    "clearcoatRoughness",
    "sheenColor",
    "sheenRoughness",
    "iridescence",
    "iridescenceIOR",
    "iridescenceThickness",
    "anisotropy",
    "anisotropyRotation",
    "dispersion",
  ];
  if (opts.abi) layout.surface.abi = opts.abi;
  if (opts.noParams) {
    layout.uniformBlock = { size: 0, fields: [], defaults: [] };
  }

  let wgsl = fs.readFileSync(path.join(fixtureDir, "rock.wgsl"), "utf8");
  wgsl = wgsl
    .replace(
      "  transmission : f32,\n};",
      `  transmission : f32,
  sheenColor : vec3<f32>,
  sheenRoughness : f32,
  iridescence : f32,
  iridescenceIOR : f32,
  iridescenceThickness : f32,
  anisotropy : f32,
  anisotropyRotation : f32,
  dispersion : f32,
};`,
    )
    .replace(
      "  return SelenaSurface(",
      `  let selenaOut_sheenColor = vec3<f32>(0.9, 0.4, 0.2);
  let selenaOut_sheenRoughness = 0.35;
  let selenaOut_iridescence = 0.85;
  let selenaOut_iridescenceIOR = 1.42;
  let selenaOut_iridescenceThickness = 320.0;
  let selenaOut_anisotropy = 0.65;
  let selenaOut_anisotropyRotation = 0.785;
  let selenaOut_dispersion = 0.35;
  return SelenaSurface(`,
    )
    .replace(
      "selenaOut_transmission);",
      "selenaOut_transmission, selenaOut_sheenColor, selenaOut_sheenRoughness, selenaOut_iridescence, selenaOut_iridescenceIOR, selenaOut_iridescenceThickness, selenaOut_anisotropy, selenaOut_anisotropyRotation, selenaOut_dispersion);",
    );

  let glsl = fs.readFileSync(path.join(fixtureDir, "rock.glsl"), "utf8");
  glsl = glsl
    .replace(
      "  float transmission;\n};",
      `  float transmission;
  vec3 sheenColor;
  float sheenRoughness;
  float iridescence;
  float iridescenceIOR;
  float iridescenceThickness;
  float anisotropy;
  float anisotropyRotation;
  float dispersion;
};`,
    )
    .replace(
      "  return SelenaSurface(",
      `  vec3 selenaOut_sheenColor = vec3(0.9, 0.4, 0.2);
  float selenaOut_sheenRoughness = 0.35;
  float selenaOut_iridescence = 0.85;
  float selenaOut_iridescenceIOR = 1.42;
  float selenaOut_iridescenceThickness = 320.0;
  float selenaOut_anisotropy = 0.65;
  float selenaOut_anisotropyRotation = 0.785;
  float selenaOut_dispersion = 0.35;
  return SelenaSurface(`,
    )
    .replace(
      "selenaOut_transmission);",
      "selenaOut_transmission, selenaOut_sheenColor, selenaOut_sheenRoughness, selenaOut_iridescence, selenaOut_iridescenceIOR, selenaOut_iridescenceThickness, selenaOut_anisotropy, selenaOut_anisotropyRotation, selenaOut_dispersion);",
    );

  if (opts.noParams) {
    wgsl = wgsl
      .replace(/struct SelenaSurfaceParams[\s\S]*?selenaParams : SelenaSurfaceParams;\n/, "")
      .replace(/ \* selenaParams\.tint/g, "")
      .replace(/selenaParams\.roughness/g, "0.5");
    glsl = glsl
      .replace(/uniform vec3 selena_tint;\nuniform float selena_roughness;\n/, "")
      .replace(/ \* selena_tint/g, "")
      .replace(/selena_roughness/g, "0.5");
  }

  const mat: SurfaceMaterial = {
    kind: "custom",
    shaderBackend: "selena",
    shaderLayout: layout,
    customFragment: glsl,
    customFragmentWGSL: wgsl,
    customUniforms: opts.noParams ? {} : { albedo: "/rock.png", tint: [0.9, 0.85, 0.8], roughness: 0.6 },
  };
  if (opts.displace) {
    layout.surface.displace = true;
    mat.customVertex = opts.displaceGLSL || `SelenaDisplaceOut selenaDisplace(vec3 pos, vec3 normal, vec2 uv, float time) {
  float wave = sin(pos.x * 4.0 + time) * ${opts.noParams ? "0.1" : "selena_roughness * 0.1"};
  return SelenaDisplaceOut(pos + normal * wave, normalize(normal + vec3(wave, 0.0, 0.0)));
}`;
    mat.customVertexWGSL = opts.displaceWGSL || `fn selenaDisplace(pos : vec3<f32>, normal : vec3<f32>, uv : vec2<f32>, time : f32) -> SelenaDisplaceOut {
  let wave = sin(pos.x * 4.0 + time) * ${opts.noParams ? "0.1" : "selenaParams.roughness * 0.1"};
  return SelenaDisplaceOut(pos + normal * wave, normalize(normal + vec3<f32>(wave, 0.0, 0.0)));
}`;
  }
  return mat;
}

test("WebGPU Surface v2 exposes all 9 Wave B lobes while keeping base WGSL_PBR_FRAGMENT untouched", () => {
  const c = rendererContext("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  assert.match(base, /material\.sheenColor/);
  assert.match(base, /material\.dispersion/);

  const v2 = makeSurfaceV2Material();
  const shader = c.sceneWebGPUSelenaSurfaceFragment(base, v2);
  assert.match(shader, /var<private> gosxSurfaceDispersion: f32 = 0\.0;/);
  assert.match(shader, /max\(gosxSurfaceDispersion, 0\.0\)/);
  assert.doesNotMatch(shader, /max\(material\.dispersion/);

  const color = shader.slice(shader.indexOf("fn gosxPBRColor(in: VertexOutput)"), shader.indexOf("@fragment fn fragmentMain"));
  assert.match(color, /var surfaceClearcoatRoughness = gosxS\.clearcoatRoughness;/);
  assert.match(color, /let surfaceSheenColor = gosxS\.sheenColor;/);
  assert.match(color, /let surfaceSheenRoughness = clamp\(gosxS\.sheenRoughness, 0\.07, 1\.0\);/);
  assert.match(color, /let surfaceIridescenceThickness = max\(gosxS\.iridescenceThickness, 0\.0\);/);
  assert.match(color, /let surfaceAnisotropy = clamp\(gosxS\.anisotropy, -1\.0, 1\.0\);/);
  assert.match(color, /let surfaceAnisotropyRotation = gosxS\.anisotropyRotation;/);
  assert.match(color, /gosxSurfaceDispersion = gosxS\.dispersion;/);
  assert.match(color, /clamp\(gosxS\.iridescence, 0\.0, 1\.0\)/);
  assert.match(color, /max\(gosxS\.iridescenceIOR, 1\.0\)/);
  assert.match(color, /gosxSetupLobes\([^;]*surfaceClearcoatRoughness[^;]*surfaceSheenRoughness, surfaceSheenColor[^;]*surfaceIridescenceThickness, surfaceAnisotropy, surfaceAnisotropyRotation/);

  // Selective subset leaves unauthored lobes reading standard material.* fields.
  const subset = makeSurfaceV2Material({ outputs: ["iridescence", "anisotropy"] });
  const subShader = c.sceneWebGPUSelenaSurfaceFragment(base, subset);
  const subColor = subShader.slice(subShader.indexOf("fn gosxPBRColor(in: VertexOutput)"), subShader.indexOf("@fragment fn fragmentMain"));
  assert.match(subColor, /clamp\(gosxS\.iridescence, 0\.0, 1\.0\)/);
  assert.match(subColor, /surfaceAnisotropy/);
  assert.match(subColor, /material\.sheenColor/);
  assert.match(subColor, /material\.iridescenceIOR/);
  assert.match(subShader, /max\(material\.dispersion, 0\.0\)/);

  // Explicit selena.surface.v2 ABI with version=2 is accepted; bare abi="selena.surface.v2" without version/outputs is rejected.
  const v2ABI = makeSurfaceV2Material({ abi: "selena.surface.v2" });
  assert.ok(c.sceneWebGPUSelenaSurfaceHook(v2ABI).includes("selenaSurface("));
  const bareInvalid = { ...v2ABI, shaderLayout: { kind: "surface", surface: { abi: "selena.surface.v2" } } };
  assert.equal(c.sceneWebGPUSelenaSurfaceHook(bareInvalid), "");
});

test("WebGL2 Surface v2 exposes all 9 Wave B lobes and validates with glslangValidator", (t) => {
  const c = rendererContext("webgl");
  const base = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", c);
  const v2 = makeSurfaceV2Material();
  const shader = c.sceneWebGLSelenaSurfaceFragment(base, v2);

  assert.match(shader, /uniform float u_dispersion;\nfloat gosxSurfaceDispersion = 0\.0;/);
  assert.match(shader, /max\(gosxSurfaceDispersion, 0\.0\)/);
  const main = shader.slice(shader.indexOf("void main() {"));
  assert.match(main, /surfaceClearcoatRoughness = gosxS\.clearcoatRoughness/);
  assert.match(main, /vec3 surfaceSheenColor = gosxS\.sheenColor;/);
  assert.match(main, /float surfaceSheenRoughness = clamp\(gosxS\.sheenRoughness, 0\.07, 1\.0\);/);
  assert.match(main, /float surfaceIridescenceThickness = max\(gosxS\.iridescenceThickness, 0\.0\);/);
  assert.match(main, /float surfaceAnisotropy = clamp\(gosxS\.anisotropy, -1\.0, 1\.0\);/);
  assert.match(main, /float surfaceAnisotropyRotation = gosxS\.anisotropyRotation;/);
  assert.match(main, /gosxSurfaceDispersion = gosxS\.dispersion;/);
  assert.match(main, /clamp\(gosxS\.iridescence, 0\.0, 1\.0\)/);
  assert.match(main, /max\(gosxS\.iridescenceIOR, 1\.0\)/);
  assert.match(main, /gosxSetupLobes\([^;]*surfaceClearcoatRoughness[^;]*surfaceSheenRoughness, surfaceSheenColor[^;]*surfaceIridescenceThickness, surfaceAnisotropy, surfaceAnisotropyRotation/);

  validateGLSL(t, c.scenePBRFragmentSourceForContext({ getExtension: () => null, getParameter: () => 16 }, shader), ".frag");
  validateGLSL(t, c.scenePBRFragmentSourceForContext({ getExtension: () => null, getParameter: () => 12 }, shader), ".frag");
});

test("WebGL2 selenaDisplace composes before model, skinning, and instancing transforms and validates", (t) => {
  const c = rendererContext("webgl");
  const v2Displace = makeSurfaceV2Material({ displace: true });

  const staticVert = c.sceneWebGLSelenaSurfaceVertex(vm.runInContext("SCENE_PBR_VERTEX_SOURCE", c), v2Displace);
  const skinnedVert = c.sceneWebGLSelenaSurfaceVertex(vm.runInContext("SCENE_PBR_SKINNED_VERTEX_SOURCE", c), v2Displace);
  const instancedVert = c.sceneWebGLSelenaSurfaceVertex(vm.runInContext("SCENE_PBR_INSTANCED_VERTEX_SOURCE", c), v2Displace);

  for (const [label, src] of [["static", staticVert], ["skinned", skinnedVert], ["instanced", instancedVert]]) {
    assert.match(src, /struct SelenaDisplaceOut/, label);
    assert.match(src, /uniform float u_time;/, label);
    assert.match(src, /uniform float selena_roughness;/, label);
    assert.match(src, /gosxApplyCustomVertex\(gosxPosition, gosxNormal, gosxUV\);/, label);
    validateGLSL(t, src, ".vert");
  }
  assert.ok(skinnedVert.indexOf("gosxApplyCustomVertex") < skinnedVert.indexOf("mat4 skinMatrix"), "displace precedes skinning");
  assert.ok(instancedVert.indexOf("gosxApplyCustomVertex") < instancedVert.indexOf("a_instanceMatrix * vec4(gosxPosition"), "displace precedes instancing");
  assert.match(instancedVert, /gosxWindOffset\(a_instanceMatrix, gosxPosition\)/, "wind offset uses displaced position");

  // vec3-only displacement signature works as well.
  const vec3Displace = makeSurfaceV2Material({
    displace: true,
    displaceGLSL: "vec3 selenaDisplace(vec3 pos, vec3 normal, vec2 uv, float time) { return pos + normal * sin(time); }",
  });
  const vec3Vert = c.sceneWebGLSelenaSurfaceVertex(vm.runInContext("SCENE_PBR_VERTEX_SOURCE", c), vec3Displace);
  assert.match(vec3Vert, /position = selenaDisplace\(position, normal, uv, u_time\);/);
  validateGLSL(t, vec3Vert, ".vert");
});

test("WebGPU selenaDisplace composes before model/wind transforms and exposes time & params at @group(2)", () => {
  const c = rendererContext("webgpu");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };

  const v2Displace = makeSurfaceV2Material({ displace: true });
  const staticVert = c.sceneWebGPUSelenaSurfaceVertex(vm.runInContext("WGSL_PBR_VERTEX", c), v2Displace);
  const instVert = c.sceneWebGPUSelenaSurfaceVertex(vm.runInContext("WGSL_PBR_INSTANCED_VERTEX", c), v2Displace);
  const cullVert = c.sceneWebGPUSelenaSurfaceVertex(vm.runInContext("WGSL_PBR_INSTANCED_CULL_VERTEX", c), v2Displace);

  for (const [label, src] of [["static", staticVert], ["instanced", instVert], ["cull", cullVert]]) {
    assert.match(src, /struct SelenaDisplaceOut/, label);
    assert.match(src, /@group\(2\) @binding\(0\) var<uniform> selenaParams : SelenaSurfaceParams;/, label);
    assert.match(src, /gosxDisplaceTime : vec4<f32>,/, label);
    assert.match(src, /let gosxD = selenaDisplace\(gosxPos, gosxNorm, gosxUV, selenaParams\.gosxDisplaceTime\.x\);/, label);
  }
  assert.match(staticVert, /objectModel \* vec4f\(gosxPos, 1\.0\)/);
  assert.match(staticVert, /gosxAffineNormal\(objectModel, gosxNorm\)/);
  assert.match(instVert, /gosxWindSway\(model, gosxPos\)/);
  assert.match(instVert, /gosxAffineNormal\(model, gosxNorm\)/);

  // Zero-param displacement creates SelenaDisplaceFrame at @group(2) @binding(0) and uploads frame.time.
  const noParamDisplace = makeSurfaceV2Material({ displace: true, noParams: true });
  const noParamVert = c.sceneWebGPUSelenaSurfaceVertex(vm.runInContext("WGSL_PBR_VERTEX", c), noParamDisplace);
  assert.match(noParamVert, /struct SelenaDisplaceFrame/);
  assert.match(noParamVert, /selenaDisplace\(gosxPos, gosxNorm, gosxUV, selenaDisplaceFrame\.gosxDisplaceTime\.x\)/);

  const writes: [buffer: object, offset: number, values: number[]][] = [];
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: object, offset: number, data: Float32Array, start = 0, size = data.length) {
        writes.push([buffer, offset, Array.from(data.subarray(start, start + size))]);
      },
    },
    createBuffer: (desc: object) => ({ desc, destroy() {} }),
    createBindGroupLayout: (desc: object) => ({ desc }),
    createPipelineLayout: (desc: object) => ({ desc }),
    createShaderModule: (desc: object) => ({ desc }),
    createBindGroup: (desc: object) => ({ desc }),
  });
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const variant = c.sceneWebGPUSelenaSurfaceVariant(
    device,
    resources,
    v2Displace,
    "frame",
    "material",
    vm.runInContext("WGSL_PBR_FRAGMENT", c),
    vm.runInContext("WGSL_PBR_VERTEX", c),
    vm.runInContext("WGSL_PBR_INSTANCED_VERTEX", c),
  );
  assert.equal(variant.groupLayout.desc.entries[0].visibility, c.GPUShaderStage.VERTEX | c.GPUShaderStage.FRAGMENT);
  assert.ok(variant.vertex && variant.instancedVertex, "vertex and instancedVertex modules created");
  assert.equal(variant.displaceExtraTime, true);

  c.sceneWebGPUSelenaSurfaceFrame(resources);
  c.sceneWebGPUSelenaSurfaceGroup(device, resources, v2Displace, variant, { time: 4.5 });
  assert.equal(writes.length, 1);
  // 16 bytes of params (4 floats) + gosxDisplaceTime at float index 4.
  assert.equal(writes[0][2][4], 4.5);
});

test("Runtime surface warmup and cache telemetry counters work on both WebGL2 and WebGPU", () => {
  // WebGL2 cache warmup + stats + u_time upload
  const wgl = rendererContext("webgl");
  type ScalarUniform = "u_time" | "selena_roughness";
  const uploaded: ([name: ScalarUniform, value: number] | [name: "selena_tint", value: number[]])[] = [];
  const gl = new Proxy<Record<string | symbol, unknown>>({
    VERTEX_SHADER: 35633,
    FRAGMENT_SHADER: 35632,
    COMPILE_STATUS: 35713,
    LINK_STATUS: 35714,
    createShader: (type: number) => ({ type }),
    shaderSource: () => {},
    getShaderParameter: () => true,
    createProgram: () => ({}),
    getProgramParameter: () => true,
    getExtension: () => null,
    getAttribLocation: () => 0,
    getUniformLocation: (_p: object, name: string) => name,
    uniform1f: (loc: ScalarUniform, v: number) => uploaded.push([loc, v]),
    uniform3fv: (loc: "selena_tint", v: Iterable<number>) => uploaded.push([loc, Array.from(v)]),
  }, { get: (target, key) => (key in target ? target[key] : () => null) });

  const cache = new Map();
  const matDisplace = makeSurfaceV2Material({ displace: true });
  const warmStats = wgl.sceneWebGLWarmupSelenaSurfaces(gl, cache, [matDisplace, { kind: "standard" }], [false, "instanced"]);
  assert.deepEqual({ ...warmStats }, { hits: 0, misses: 0, warmups: 2, entries: 2, failed: 0 });

  const prog = wgl.sceneWebGLSelenaSurfaceProgram(gl, cache, matDisplace, false);
  assert.ok(prog && prog.surfaceTime === "u_time");
  wgl.sceneWebGLUploadSelenaSurface(gl, prog, matDisplace, (_m: object, _l: object, field: { name: string }) => (field.name === "time" ? 7.25 : matDisplace.customUniforms[field.name]));
  assert.ok(uploaded.some(([loc, v]) => loc === "u_time" && Math.abs(v - 7.25) < 1e-6));

  const coldMat = makeSurfaceV2Material({ outputs: ["iridescence"] });
  wgl.sceneWebGLSelenaSurfaceProgram(gl, cache, coldMat, false);
  const afterStats = wgl.sceneWebGLSelenaSurfaceStats(cache);
  assert.equal(afterStats.warmups, 2);
  assert.equal(afterStats.hits, 1);
  assert.equal(afterStats.misses, 1);
  assert.equal(afterStats.entries, 3);

  // WebGPU cache warmup + stats
  const wgpu = rendererContext("webgpu");
  wgpu.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  wgpu.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = checkGPUBindings({
    queue: { writeBuffer() {} },
    createBuffer: (desc: object) => ({ desc, destroy() {} }),
    createBindGroupLayout: (desc: object) => ({ desc }),
    createPipelineLayout: (desc: object) => ({ desc }),
    createShaderModule: (desc: object) => ({ desc }),
    createBindGroup: (desc: object) => ({ desc }),
  });
  const resources = wgpu.sceneWebGPUSelenaSurfaceResources();
  const fragBase = vm.runInContext("WGSL_PBR_FRAGMENT", wgpu);
  const gWarm = wgpu.sceneWebGPUWarmupSelenaSurfaces(device, resources, [matDisplace, { kind: "standard" }], "frame", "material", fragBase);
  assert.deepEqual(JSON.parse(JSON.stringify(gWarm)), {
    hits: 0,
    misses: 0,
    warmups: 1,
    variants: 1,
    states: 0,
    capabilityNegotiation: {
      checks: 1,
      fallbacks: 0,
      lastRequired: [],
      lastMissing: [],
      selected: "selena-surface",
    },
  });

  wgpu.sceneWebGPUSelenaSurfaceVariant(device, resources, matDisplace, "frame", "material", fragBase);
  wgpu.sceneWebGPUSelenaSurfaceVariant(device, resources, coldMat, "frame", "material", fragBase);
  assert.deepEqual(JSON.parse(JSON.stringify(wgpu.sceneWebGPUSelenaSurfaceStats(resources))), {
    hits: 1,
    misses: 1,
    warmups: 1,
    variants: 2,
    states: 0,
    capabilityNegotiation: {
      checks: 2,
      fallbacks: 0,
      lastRequired: [],
      lastMissing: [],
      selected: "selena-surface",
    },
  });
});
